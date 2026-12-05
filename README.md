# Lumina — studio de vidéos de prière

Outil web : audio (importé ou généré avec MiniMax) → storyboard de vidéos Pexels / Pixabay choisies par l'IA → MP4 monté
(mouvement lent, couleurs, vignette, fondus, particules, musique qui baisse sous la voix), avec chapitres YouTube.

Onglets : **Studio**, **L'Espion** (analyse d'une chaîne YouTube), **Adapter** (réécriture française d'une vidéo),
**Musique** (bibliothèque dans le navigateur), **Réglages** (clés gardées dans le navigateur).

Clés : Pexels, Pixabay, Groq, MiniMax (dans Réglages, ou en variables d'environnement `PEXELS_API_KEY`,
`PIXABAY_API_KEY`, `GROQ_API_KEY`, `MINIMAX_API_KEY`). `APP_PASSWORD` (facultatif) protège l'outil.

Déploiement : Render, runtime Docker (voir `render.yaml`).
