# Action GitHub BugCatcher

Relit chaque pull request, rejoue chaque alerte dans un conteneur isolé et ne publie que les alertes reproduites, avec un correctif en bloc « suggestion ».

Ce dossier est la source de l'action. Il est publié tel quel dans le dépôt **public** `bugcatcher-action` (tag `v1`), que les clients référencent dans leur workflow.

## Fonctionnement
1. Envoie le diff et les fichiers JS/TS modifiés à BugCatcher (jeton `BUGCATCHER_TOKEN`).
2. Pour chaque alerte reçue : installe les dépendances (`npm ci`, seule étape avec réseau), puis lance le test dans `node:24-slim` **sans réseau, sans capacités, sans secrets**, avec 1 Go de mémoire, 1 processeur et 2 minutes maximum.
3. Une alerte est **reproduite** si son test échoue sur le code de la PR **et** réussit avec le correctif. Sinon elle est écartée.
4. Les alertes reproduites sont publiées en commentaires de revue avec le correctif ; un commentaire de résumé est mis à jour à chaque passage.

## Limites actuelles
- JavaScript / TypeScript avec npm. Les tests sont exécutés avec `node --test` (Node 24).
- Les PR venant de forks ne reçoivent pas les secrets : elles sont ignorées.
