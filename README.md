# Cuisine

Appli de cuisine (PWA) : installable sur l'écran d'accueil, fonctionne hors connexion, synchronisée via Supabase.
Appli à part entière, séparée de Budget et de Camion : ses propres tables et sa propre fonction (seul le compte Supabase est le même).

- **Stock** : les aliments avec leur quantité, rangés par Frigo, Fruits & légumes, Placard, Congélateur, Autres.
- **Liste de courses** : tout ce qui tombe à 0 y passe automatiquement.
- **Recettes** : l'IA propose une recette avec ce qu'il y a en stock, avec une photo du plat ; « Mes plats » garde les recettes et les plats créés à la main.
- **Planning** : la semaine midi et soir avec ses plats, et un menu proposé par l'IA à côté. Rappel du congélateur (notification la veille, deux jours avant ou le jour même, à l'heure choisie sur chaque téléphone).

- **Liste partagée** : chaque personne a son compte ; avec le code du foyer (en bas de l'appli), on partage le même stock, les mêmes courses, plats et planning.

Fichiers :
- `index.html` : toute l'appli (données dans la table `cuisine_docs`, rangées par foyer : `cuisine_foyers`, `cuisine_membres`)
- `config.js` : URL et clé publique Supabase
- `supabase/cuisine.sql` : tables et réveil du rappel (déjà appliqués)
- `supabase/fonction-cuisine.ts` : fonction Supabase `Cuisine` (recettes de l'IA, photos Pexels, rappel du congélateur).
  Secret à renseigner dans Supabase : `ANTHROPIC_API_KEY` (et `PEXELS_API_KEY` en option ; sans elle, photos libres Openverse / Wikimedia Commons).

Photos : Openverse (Flickr…), Wikimedia Commons, ou Pexels si une clé est renseignée.
