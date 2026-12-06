// Action GitHub BugCatcher : relit la pull request, rejoue chaque alerte dans un conteneur Docker isolé
// (sans réseau, sans secrets, ressources limitées) et ne publie que les alertes reproduites, avec leur correctif.
// Aucune dépendance : Node 24, git et Docker, présents sur les runners ubuntu-latest.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const IMAGE = "node:24-slim";
const DUREE_MAX_TEST_S = 120;
const EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];
const CARACTERES_MAX = 400_000;
const MARQUEUR = "<!-- bugcatcher-resume -->";

const entree = (nom) => (process.env[`INPUT_${nom.toUpperCase()}`] ?? "").trim();
const info = (m) => console.log(m);
const avertir = (m) => console.log(`::warning title=BugCatcher::${m.replace(/\n/g, "%0A")}`);
const echouer = (m) => {
  console.log(`::error title=BugCatcher::${m.replace(/\n/g, "%0A")}`);
  process.exit(1);
};
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });

// ---------- Contexte ----------

const jeton = entree("jeton");
const apiUrl = entree("api-url").replace(/\/+$/, "") || "https://bugcatcher.ai";
const githubToken = entree("github-token");
const evenement = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const pr = evenement.pull_request;
const depot = process.env.GITHUB_REPOSITORY;

if (!pr) {
  info("Pas de pull request dans cet événement : rien à relire.");
  process.exit(0);
}
if (!jeton) {
  // Cas des pull requests venant d'un fork : GitHub ne leur transmet pas les secrets.
  avertir("Secret BUGCATCHER_TOKEN absent (pull request depuis un fork, ou secret non créé) : relecture ignorée.");
  process.exit(0);
}

// ---------- GitHub ----------

async function github(chemin, options = {}) {
  const reponse = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}${chemin}`, {
    ...options,
    headers: {
      authorization: `Bearer ${githubToken}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
    },
  });
  if (!reponse.ok) throw new Error(`GitHub ${reponse.status} : ${await reponse.text()}`);
  return reponse.status === 204 ? null : reponse.json();
}

/** Crée ou met à jour l'unique commentaire de résumé BugCatcher de la pull request. */
async function publierResume(corps) {
  const texte = `${MARQUEUR}\n${corps}`;
  try {
    const commentaires = await github(`/repos/${depot}/issues/${pr.number}/comments?per_page=100`);
    const existant = commentaires.find((c) => c.body?.startsWith(MARQUEUR));
    if (existant) {
      await github(`/repos/${depot}/issues/comments/${existant.id}`, { method: "PATCH", body: JSON.stringify({ body: texte }) });
    } else {
      await github(`/repos/${depot}/issues/${pr.number}/comments`, { method: "POST", body: JSON.stringify({ body: texte }) });
    }
  } catch (e) {
    avertir(`Impossible de commenter la pull request (vérifiez « permissions: pull-requests: write ») : ${e.message}`);
  }
}

// ---------- BugCatcher ----------

async function bugcatcher(chemin, corps) {
  const reponse = await fetch(`${apiUrl}${chemin}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify(corps),
  });
  const donnees = await reponse.json().catch(() => ({}));
  return { statut: reponse.status, donnees };
}

// ---------- Préparation de la demande ----------

function preparerDemande() {
  const base = pr.base.sha;
  const tete = pr.head.sha;
  const diff = git("diff", "--unified=3", `${base}...${tete}`);
  const chemins = git("diff", "--name-only", "--diff-filter=AM", `${base}...${tete}`)
    .split("\n")
    .filter((c) => c && EXTENSIONS.some((e) => c.toLowerCase().endsWith(e)));

  const fichiers = [];
  let total = 0;
  for (const chemin of chemins) {
    if (!existsSync(chemin)) continue;
    const contenu = readFileSync(chemin, "utf8");
    if (total + contenu.length > CARACTERES_MAX) {
      avertir(`Fichiers trop volumineux : ${chemin} et les suivants ne sont pas relus.`);
      break;
    }
    total += contenu.length;
    fichiers.push({ chemin, contenu });
  }
  return {
    depot,
    pr: { numero: pr.number, titre: pr.title ?? "", sha: tete },
    diff,
    fichiers,
    contexte: existsSync("package.json") ? { package_json: readFileSync("package.json", "utf8").slice(0, 50_000) } : {},
  };
}

// ---------- Rejeu isolé ----------

function docker(args, dureeMaxS) {
  const r = spawnSync("timeout", ["--kill-after=10", String(dureeMaxS), "docker", ...args], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  return { code: r.status ?? 1, sortie: `${r.stdout ?? ""}${r.stderr ?? ""}`, expire: r.status === 124 };
}

const utilisateur = `${process.getuid()}:${process.getgid()}`;

function installerDependances() {
  if (!existsSync("package.json")) return;
  const commande = existsSync("package-lock.json") ? "npm ci --no-audit --no-fund" : "npm install --no-audit --no-fund";
  info(`Installation des dépendances (${commande})…`);
  // Seule étape avec réseau, sans aucun secret transmis au conteneur.
  const r = docker(
    ["run", "--rm", "--user", utilisateur, "-e", "HOME=/tmp", "-v", `${process.cwd()}:/depot`, "-w", "/depot", IMAGE, "sh", "-c", commande],
    600,
  );
  if (r.code !== 0) avertir(`Installation des dépendances en échec, les tests risquent d'être écartés.\n${r.sortie.slice(-2000)}`);
}

/** Lance un test dans un conteneur sans réseau, sans capacités, avec mémoire, processeur et durée limités. */
function lancerTest(fichierTest) {
  return docker(
    [
      "run", "--rm",
      "--network", "none",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges",
      "--memory", "1g", "--cpus", "1", "--pids-limit", "256",
      "--user", utilisateur,
      "-e", "HOME=/tmp", "-e", "CI=true",
      "-v", `${process.cwd()}:/depot`, "-w", "/depot",
      IMAGE, "node", "--test", "--test-reporter=spec", fichierTest,
    ],
    DUREE_MAX_TEST_S,
  );
}

/** Remet le dépôt dans l'état de la pull request (annule le test écrit, le correctif et tout fichier créé). */
function reinitialiser() {
  git("checkout", "--", ".");
  git("clean", "-fdq", "-e", "node_modules");
}

const ERREURS_CHARGEMENT = /ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED/;

function appliquerCorrectif(alerte) {
  const lignes = readFileSync(alerte.fichier, "utf8").split("\n");
  const debut = alerte.correctif_ligne_debut - 1;
  const fin = alerte.correctif_ligne_fin;
  if (debut < 0 || fin > lignes.length) return false;
  lignes.splice(debut, fin - debut, ...alerte.correctif_code.replace(/\n$/, "").split("\n"));
  writeFileSync(alerte.fichier, lignes.join("\n"));
  return true;
}

/**
 * Une alerte est reproduite si son test ÉCHOUE sur le code de la pull request (sans erreur de chargement)
 * ET RÉUSSIT une fois le correctif appliqué. Sinon, elle est écartée.
 */
function rejouer(alerte) {
  writeFileSync(alerte.test_fichier, alerte.test_code);
  const avant = lancerTest(alerte.test_fichier);
  reinitialiser();

  const journal = [`$ node --test ${alerte.test_fichier}   # code de la pull request`, avant.sortie.slice(-6000)];
  let verdict = "ecartee";
  let raison;

  if (avant.expire) raison = "test trop long, interrompu";
  else if (avant.code === 0) raison = "le test réussit sur le code actuel : problème non reproduit";
  else if (ERREURS_CHARGEMENT.test(avant.sortie)) raison = "le test n'a pas pu se charger";
  else if (!appliquerCorrectif(alerte)) raison = "le correctif ne s'applique pas au fichier";
  else {
    writeFileSync(alerte.test_fichier, alerte.test_code);
    const apres = lancerTest(alerte.test_fichier);
    reinitialiser();
    journal.push(`\n$ node --test ${alerte.test_fichier}   # avec le correctif proposé`, apres.sortie.slice(-4000));
    if (apres.code === 0) verdict = "reproduite";
    else raison = "le correctif proposé ne fait pas passer le test";
  }
  journal.push(`\nVerdict : ${verdict === "reproduite" ? "reproduit, et corrigé par le correctif" : `écarté (${raison})`}`);
  return { alerte_id: alerte.id, verdict, journal: journal.join("\n").slice(-19_000) };
}

// ---------- Publication ----------

const GRAVITE = { critique: "🔴 Critique", haute: "🟠 Haute", moyenne: "🟡 Moyenne", basse: "⚪ Basse" };

function corpsAlerte(alerte, resultat, avecSuggestion) {
  const correctif = avecSuggestion
    ? `\`\`\`suggestion\n${alerte.correctif_code.replace(/\n$/, "")}\n\`\`\``
    : `Lignes ${alerte.correctif_ligne_debut} à ${alerte.correctif_ligne_fin} de \`${alerte.fichier}\` :\n\`\`\`\n${alerte.correctif_code.replace(/\n$/, "")}\n\`\`\``;
  return `**BugCatcher — ${alerte.categorie === "faille" ? "Faille" : "Bug"} · ${GRAVITE[alerte.gravite]} : ${alerte.titre}**

${alerte.explication}

<details><summary>Comment BugCatcher l'a reproduit</summary>

Test exécuté dans un conteneur isolé (sans réseau ni secrets) : il échoue sur le code de la pull request et réussit avec le correctif.

\`\`\`js
${alerte.test_code}
\`\`\`

\`\`\`
${resultat.journal.slice(-3000)}
\`\`\`
</details>

**Correctif proposé**
${correctif}`;
}

async function publierAlertes(alertes, resultats) {
  const confirmees = alertes.filter((a) => resultats.find((r) => r.alerte_id === a.id)?.verdict === "reproduite");
  if (confirmees.length === 0) return 0;
  const resultat = (a) => resultats.find((r) => r.alerte_id === a.id);

  try {
    await github(`/repos/${depot}/pulls/${pr.number}/reviews`, {
      method: "POST",
      body: JSON.stringify({
        commit_id: pr.head.sha,
        event: "COMMENT",
        comments: confirmees.map((a) => ({
          path: a.fichier,
          side: "RIGHT",
          line: a.correctif_ligne_fin,
          ...(a.correctif_ligne_debut < a.correctif_ligne_fin ? { start_line: a.correctif_ligne_debut, start_side: "RIGHT" } : {}),
          body: corpsAlerte(a, resultat(a), true),
        })),
      }),
    });
  } catch {
    // Lignes hors du diff : GitHub refuse les commentaires en ligne. On publie le correctif dans un commentaire simple.
    for (const a of confirmees) {
      await github(`/repos/${depot}/issues/${pr.number}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: corpsAlerte(a, resultat(a), false) }),
      }).catch((e) => avertir(`Commentaire non publié : ${e.message}`));
    }
  }
  return confirmees.length;
}

// ---------- Déroulé ----------

const demande = preparerDemande();
info(`Relecture de la pull request #${pr.number} : ${demande.fichiers.length} fichier(s) JS/TS modifié(s).`);

const analyse = await bugcatcher("/api/v1/relectures", demande).catch((e) => ({ statut: 0, donnees: { erreur: e.message } }));
if (analyse.statut === 401 || analyse.statut === 403) echouer(analyse.donnees.erreur ?? "Jeton refusé.");
if (analyse.statut !== 200) {
  const message = analyse.donnees.erreur ?? `Service BugCatcher injoignable (${analyse.statut}).`;
  avertir(message);
  if (analyse.statut === 413 || analyse.statut === 429) await publierResume(`**BugCatcher** — relecture non effectuée : ${message}`);
  process.exit(0);
}

const { relecture_id: relectureId, alertes } = analyse.donnees;
const lienDetail = `${apiUrl}/app/relectures/${relectureId}`;

if (alertes.length === 0) {
  await publierResume(`**BugCatcher** — aucun problème prouvable trouvé sur \`${pr.head.sha.slice(0, 7)}\`. [Détail](${lienDetail})`);
  process.exit(0);
}

info(`${alertes.length} signal(aux) à rejouer en environnement isolé.`);
let resultats;
try {
  installerDependances();
  resultats = alertes.map((a) => {
    info(`Rejeu : ${a.titre}`);
    const r = rejouer(a);
    info(`→ ${r.verdict}`);
    return r;
  });
} catch (e) {
  await bugcatcher(`/api/v1/relectures/${relectureId}/resultats`, { erreur: `Rejeu impossible : ${e.message}`.slice(0, 2000) });
  reinitialiser();
  avertir(`Rejeu impossible : ${e.message}`);
  process.exit(0);
}

await bugcatcher(`/api/v1/relectures/${relectureId}/resultats`, { resultats });
const nbConfirmees = await publierAlertes(alertes, resultats);
const nbEcartees = alertes.length - nbConfirmees;

await publierResume(
  `**BugCatcher** — ${alertes.length} signal(aux) rejoué(s) en environnement isolé sur \`${pr.head.sha.slice(0, 7)}\` : ` +
    `**${nbConfirmees} confirmé(s)**${nbConfirmees ? " (voir les commentaires, correctif proposé)" : ""}, ${nbEcartees} écarté(s) car non reproduit(s). ` +
    `[Détail](${lienDetail})`,
);
