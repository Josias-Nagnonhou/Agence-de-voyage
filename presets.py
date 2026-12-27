"""Styles prêts à l'emploi (niche chrétienne)."""

PRESETS = {
    "matin": {
        "niche": "christianisme",
        "label": "Prière du matin",
        "desc": "Aube, soleil levant, lumière dorée, nature qui s'éveille",
        "mood": "peaceful morning, sunrise, hope, new day, gratitude, soft golden light",
        "grade": "chaud",
        "queries": ["sunrise over mountains", "golden morning light forest", "sun rays through clouds",
                    "dew drops flowers morning", "calm lake morning mist", "birds flying sunrise",
                    "sunrise field wheat", "morning sun through trees", "woman praying sunrise silhouette",
                    "ocean sunrise calm waves", "sunlight through window morning", "sky timelapse sunrise"],
    },
    "soir": {
        "niche": "christianisme",
        "label": "Prière du soir",
        "desc": "Coucher de soleil, nuit étoilée, bougies, calme",
        "mood": "evening, sunset, night, rest, protection, calm, candles, stars",
        "grade": "nuit",
        "queries": ["sunset sky clouds timelapse", "starry night sky", "candle flame dark",
                    "full moon clouds night", "calm ocean dusk", "person praying silhouette sunset",
                    "fireplace night cozy", "night lake reflection stars", "milky way timelapse",
                    "sunset over sea", "lantern light night", "evening sky purple clouds"],
    },
    "adoration": {
        "niche": "christianisme",
        "label": "Louange & adoration",
        "desc": "Lumière céleste, mains levées, église, croix",
        "mood": "worship, glory, heavenly light, praise, majesty, divine presence",
        "grade": "or",
        "queries": ["heavenly light rays clouds", "hands raised worship", "church interior light rays",
                    "cross on hill sunset", "light through clouds sky", "church candles",
                    "sun rays heaven", "worship concert crowd hands", "stained glass church light",
                    "golden clouds sky", "open bible light", "cathedral interior"],
    },
    "delivrance": {
        "niche": "christianisme",
        "label": "Combat spirituel & délivrance",
        "desc": "Ciel d'orage, lumière qui perce, chaînes, feu",
        "mood": "spiritual battle, deliverance, breakthrough, power, victory, storm then light",
        "grade": "dramatique",
        "queries": ["storm clouds lightning", "light breaking through dark clouds", "breaking chains",
                    "ocean waves storm", "fire flames dark background", "sunrise after storm",
                    "mountain peak dramatic clouds", "eagle flying sky", "thunderstorm timelapse",
                    "waterfall powerful", "lion walking", "rays of light dark forest"],
    },
    "sommeil": {
        "niche": "christianisme",
        "label": "Prière pour dormir & Psaumes",
        "desc": "Nuit douce, pluie, lune, eau calme",
        "mood": "sleep, peace, night, rest, gentle, quiet, safety",
        "grade": "nuit",
        "queries": ["night sky stars slow", "rain on window night", "moonlight clouds",
                    "calm water night reflection", "candle light dark room", "aurora borealis",
                    "gentle snow falling night", "starry sky mountains", "moon over ocean",
                    "slow clouds night", "forest night moonlight", "calm river night"],
    },
    "histoire": {
        "niche": "christianisme",
        "label": "Histoire biblique",
        "desc": "Désert, ruines antiques, paysages du Moyen-Orient",
        "mood": "ancient times, bible history, desert, ancient cities, epic, timeless",
        "grade": "cinema",
        "queries": ["desert sand dunes", "ancient ruins", "old parchment scroll", "middle east landscape",
                    "shepherd sheep field", "dramatic mountains clouds", "ancient stone city",
                    "jerusalem old city", "olive trees", "sea of galilee", "camel desert caravan",
                    "starry desert night"],
    },

    # ----- Islam -----
    "rappel": {
        "niche": "islam",
        "label": "Rappel & sagesse",
        "desc": "Désert, ciel, nature calme, lumière douce",
        "mood": "reminder, wisdom, patience, trust in God, humility, peaceful nature",
        "grade": "chaud",
        "queries": ["desert dunes sunset", "golden light clouds", "calm ocean waves", "mountains clouds timelapse",
                    "sun rays through trees", "walking alone desert", "rain drops leaves", "starry desert night",
                    "river flowing forest", "silhouette man sunset", "sky timelapse clouds", "wheat field wind"],
    },
    "douaa": {
        "niche": "islam",
        "label": "Invocations (dou'as)",
        "desc": "Mains levées, ciel, lanternes, nuit paisible",
        "mood": "supplication, hope, humility, mercy, night, light",
        "grade": "or",
        "queries": ["hands raised prayer silhouette", "lantern light night", "prayer beads hands", "night sky stars",
                    "sunrise light clouds", "candle lantern dark", "moon clouds night", "light rays clouds",
                    "calm lake reflection", "sunset sky golden", "open book light", "misty mountains sunrise"],
    },
    "recits": {
        "niche": "islam",
        "label": "Récits & histoire",
        "desc": "Désert, caravanes, ruines antiques, Moyen-Orient",
        "mood": "ancient times, history, desert journey, epic, timeless",
        "grade": "cinema",
        "queries": ["desert sand dunes", "camel caravan desert", "ancient ruins", "old city stone walls",
                    "middle east landscape", "palm trees oasis", "starry desert night", "sandstorm desert",
                    "old parchment", "mountain valley dramatic", "sea waves dramatic", "fire night desert"],
    },
    "mosquees": {
        "niche": "islam",
        "label": "Lieux saints & mosquées",
        "desc": "Architecture islamique, coupoles, minarets",
        "mood": "sacred places, architecture, serenity, devotion",
        "grade": "or",
        "queries": ["mosque architecture", "mosque dome sunset", "minaret sky", "islamic architecture arches",
                    "mosque interior light", "mosque night lights", "geometric pattern islamic", "mosque courtyard",
                    "lanterns mosque", "sunset minaret silhouette", "mosaic tiles pattern", "mosque aerial"],
    },
    "sommeil_islam": {
        "niche": "islam",
        "label": "Coran & nuit paisible",
        "desc": "Nuit, pluie, lune, eau calme pour s'endormir",
        "mood": "sleep, peace, night, calm, tranquility",
        "grade": "nuit",
        "queries": ["night sky stars slow", "rain on window night", "moonlight clouds", "calm water night reflection",
                    "lantern night", "starry sky mountains", "moon over ocean", "slow clouds night",
                    "desert night stars", "calm river night", "aurora sky", "night forest moonlight"],
    },
}

PRESETS.update({
    "decryptage": {
        "niche": "football", "label": "Décryptage de match", "desc": "Analyse d'un match : buts, tournants, stats",
        "mood": "intense, analytique, rythmé", "grade": "signature",
        "queries": ["football stadium night", "soccer ball grass", "football fans stadium", "soccer match aerial"],
    },
    "actu_foot": {
        "niche": "football", "label": "Actu & mercato", "desc": "Transferts, rumeurs, coulisses des clubs",
        "mood": "dynamique, informatif", "grade": "signature",
        "queries": ["football stadium", "soccer training", "football boots", "stadium tunnel"],
    },
    "portrait_foot": {
        "niche": "football", "label": "Portrait de joueur", "desc": "L'histoire d'un joueur, de ses débuts à la gloire",
        "mood": "émouvant, épique", "grade": "or",
        "queries": ["soccer player silhouette", "football stadium lights", "young boy football street", "trophy celebration"],
    },
    "histoire_foot": {
        "niche": "football", "label": "Histoire & légendes", "desc": "Grands matchs, scandales, récits du foot",
        "mood": "narratif, mystérieux", "grade": "dramatique",
        "queries": ["old football stadium", "soccer ball vintage", "stadium night fog", "football crowd"],
    },
})

PRESETS.update({
    "enseignements": {
        "niche": "devperso", "label": "Enseignements d'un grand auteur", "desc": "Les leçons d'un maître du succès, ton posé et inspirant",
        "mood": "sagesse, réussite, discipline, inspirant, chaleureux", "grade": "sepia",
        "queries": ["businessman walking city", "man writing notebook desk", "old library books", "city skyline sunrise",
                    "man looking at city window", "entrepreneur working laptop night", "clock time passing", "chess game strategy",
                    "mountain climber summit", "sunrise road journey", "handshake business meeting", "man reading book cafe"],
    },
    "motivation": {
        "niche": "devperso", "label": "Motivation & discipline", "desc": "Discipline, effort, ne jamais abandonner",
        "mood": "intense, déterminé, énergique, dépassement de soi", "grade": "sepia",
        "queries": ["athlete running sunrise", "boxer training gym", "man training rain", "sprinter starting blocks",
                    "climbing mountain determination", "push ups training", "man running stairs city", "focused man portrait dark",
                    "marathon runners road", "early morning alarm clock", "weightlifting gym", "athlete tired determination"],
    },
    "reussite": {
        "niche": "devperso", "label": "Argent & réussite", "desc": "Mentalité, finances, habitudes des gagnants",
        "mood": "ambition, richesse, succès, confiance", "grade": "sepia",
        "queries": ["city skyline night lights", "luxury office view", "businessman suit walking", "entrepreneur planning whiteboard",
                    "stock market chart screen", "successful team meeting", "private jet airport", "modern house luxury",
                    "man signing contract", "woman entrepreneur laptop", "skyscrapers looking up", "sunrise office window"],
    },
})

PRESETS.update({
    "recit": {
        "niche": "general", "label": "Récit / documentaire", "desc": "N'importe quel sujet raconté : histoire, personnages, business, société",
        "mood": "narratif, documentaire, captivant", "grade": "cinema",
        "queries": ["old map close up", "city aerial view", "people walking street", "archive film old", "sunset landscape",
                    "hands writing letter", "crowd gathering square", "village africa aerial", "library old books", "night city lights",
                    "storm clouds sky", "road journey car"],
    },
})

PRESETS.update({
    "chiffre_vie": {
        "niche": "astro", "label": "Numérologie : ton chiffre", "desc": "Chiffre de vie, dates de naissance, nombres maîtres, chiffre par chiffre",
        "mood": "mystérieux, cosmique, révélation, calme, magique", "grade": "cosmos",
        "queries": ["starry night sky timelapse", "galaxy nebula space", "milky way stars", "golden light particles dark",
                    "full moon night clouds", "constellation stars night", "candle flame dark", "old book pages candle",
                    "cosmos universe flight", "sunrise over clouds", "sacred geometry gold", "hands open light"],
    },
    "horoscope": {
        "niche": "astro", "label": "Prévisions & horoscope", "desc": "Ton année, ton mois, la lune : ce qui t'attend signe par signe",
        "mood": "cosmique, prophétique, mystérieux, lumineux", "grade": "cosmos",
        "queries": ["planets solar system", "moon phases night", "eclipse sun moon", "starry sky timelapse mountains",
                    "galaxy rotating space", "shooting star night", "aurora borealis sky", "sunrise earth from space",
                    "night sky telescope", "stars reflection lake", "nebula colorful space", "clouds moving moonlight"],
    },
    "amour_astro": {
        "niche": "astro", "label": "Amour & compatibilité", "desc": "Signes et chiffres compatibles, âme sœur, relations",
        "mood": "doux, romantique, mystérieux, cosmique", "grade": "cosmos",
        "queries": ["couple silhouette sunset", "holding hands sunset", "starry sky couple", "rose petals dark",
                    "moon night romantic", "candles romantic dark", "heart light bokeh", "two stars night sky",
                    "couple walking beach sunset", "pink sunset clouds", "galaxy stars purple", "hands touching light"],
    },
})

PRESETS.update({
    "decryptage_film": {
        "niche": "cinema", "label": "Décryptage & secrets", "desc": "Les détails cachés, symboles et indices que personne n'a vus",
        "mood": "mystérieux, captivant, révélation, cinématographique", "grade": "cinema",
        "queries": ["movie theater dark screen", "film reel projector", "cinema seats empty", "magnifying glass detail",
                    "old film strip", "dark corridor cinematic", "city night rain cinematic", "director chair film set",
                    "clapperboard film set", "spotlight dark stage", "camera lens close up", "light through window dark room"],
    },
    "critique_film": {
        "niche": "cinema", "label": "Critique & analyse", "desc": "Ce qui marche, ce qui rate, et comment le film aurait pu être meilleur",
        "mood": "posé, analytique, passionné, cinématographique", "grade": "cinema",
        "queries": ["film set behind the scenes", "movie camera filming", "cinema audience watching", "film editing desk",
                    "popcorn cinema screen", "script pages writing", "theater curtain red", "projector light beam",
                    "storyboard drawing", "film crew working", "city skyline night", "neon lights night street"],
    },
    "theorie_film": {
        "niche": "cinema", "label": "Théories & fins expliquées", "desc": "La fin expliquée, les théories de fans, ce que la suite prépare",
        "mood": "intrigant, tendu, mystère, épique", "grade": "dramatique",
        "queries": ["mysterious fog forest", "dark clouds storm", "puzzle pieces dark", "maze aerial view",
                    "galaxy space mysterious", "old door opening light", "mirror reflection dark", "clock ticking close up",
                    "abandoned building cinematic", "red string investigation board", "silhouette man dark", "city night aerial"],
    },
})

# prière : les plus beaux plans en premier (vues aériennes au drone, nature grandiose)
for _k, _extra in {
    "matin": ["aerial sunrise mountains drone", "drone flight over clouds sunrise", "aerial forest morning mist", "aerial ocean coast sunrise"],
    "soir": ["aerial sunset ocean drone", "drone sunset over mountains", "aerial lake sunset reflection", "aerial city lights dusk"],
    "adoration": ["drone flying above clouds golden light", "aerial sun rays over valley", "aerial cross mountain top", "aerial waterfall sunlight"],
    "delivrance": ["aerial storm clouds mountains", "drone waterfall powerful aerial", "aerial ocean waves cliffs", "aerial sunrise after storm"],
    "sommeil": ["aerial night lake calm", "drone moonlight ocean", "aerial forest night mist", "aerial snowy mountains night"],
}.items():
    if _k in PRESETS:
        PRESETS[_k]["queries"] = _extra + [q for q in PRESETS[_k]["queries"] if q not in _extra]

NICHES = {
    "christianisme": {"label": "Christianisme", "desc": "Prières, psaumes, louange, délivrance", "ready": True},
    "islam": {"label": "Islam", "desc": "Rappels, invocations, récits, Coran", "ready": True},
    "football": {"label": "Football", "desc": "Décryptage de matchs et actus foot, avec tes propres images", "ready": True},
    "general": {"label": "Tout sujet", "desc": "Récit, documentaire, histoire, business, société : n'importe quel sujet", "ready": True},
    "devperso": {"label": "Développement personnel", "desc": "Motivation, discipline, réussite, enseignements de grands auteurs", "ready": True},
    "astro": {"label": "Astrologie & numérologie", "desc": "Signes, chiffres de vie, dates de naissance, prévisions, compatibilité", "ready": True},
    "cinema": {"label": "Films & séries", "desc": "Décryptages, critiques, secrets et fins expliquées de films et séries", "ready": True},
}

GRADES = {
    "aucun": "",
    "chaud": "lutyuv=u='val-5':v='val+6',eq=contrast=1.04:saturation=1.08:brightness=0.01",
    "nuit": "lutyuv=u='val+7':v='val-3',eq=contrast=1.05:saturation=0.9:brightness=-0.03",
    "or": "lutyuv=u='val-8':v='val+7',eq=contrast=1.06:saturation=1.1",
    "dramatique": "eq=contrast=1.12:saturation=0.88:brightness=-0.02,lutyuv=u='val+3'",
    "cinema": "lutyuv=u='val-4':v='val+4',eq=contrast=1.08:saturation=0.95",
    "signature": "eq=contrast=1.12:saturation=1.06,unsharp=5:5:0.5",
    "cosmos": "lutyuv=u='val+7':v='val+4',eq=contrast=1.08:saturation=1.06:brightness=-0.02",
    "sepia": "eq=contrast=1.1:saturation=0.55:brightness=-0.01,colorbalance=rs=0.08:gs=0.03:bs=-0.07:rm=0.05:bm=-0.04",
}

GRADE_LABELS = {"aucun": "Aucun (couleurs d'origine)", "chaud": "Chaud (matin)", "nuit": "Bleu nuit (soir)",
                "or": "Doré (adoration)", "dramatique": "Dramatique (combat)", "cinema": "Cinéma (histoire)", "signature": "Signature foot (premium)", "sepia": "Sépia doux (développement personnel)", "cosmos": "Cosmos (astrologie)"}

# Mots à éviter dans les vidéos (titre/tags) pour une chaîne chrétienne
BLACKLIST_COMMON = ["halloween", "zombie", "bikini", "beer", "party", "nightclub", "horror", "skull", "witch",
             "sexy", "lingerie", "alcohol", "wine", "cocktail", "cigarette", "smoking", "gun", "weapon",
             "blood", "buddha", "buddhist", "hindu", "occult", "satan",
             "demon", "devil", "tarot", "ouija", "drunk", "casino", "money cash", "tattoo", "underwear",
             "swimsuit", "kiss", "couple bed", "logo", "text animation", "lower third", "green screen",
             "chroma", "mockup", "countdown", "christmas sale", "black friday"]

BLACKLIST_NICHE = {
    "cinema": ["church", "mosque", "praying", "reaction", "react", "review channel", "podcast", "tutorial", "how to", "unboxing", "gameplay"],
    "astro": ["church", "mosque", "cross", "bible", "quran", "praying", "religious", "office", "business", "computer"],
    "devperso": ["church", "mosque", "cross", "bible", "quran", "praying", "religious"],
    "christianisme": ["mosque", "islam", "ramadan", "quran", "minaret"],
    "islam": ["church", "cross", "christmas", "bible", "jesus", "cathedral", "chapel", "nun", "priest", "statue",
              "idol", "pig", "pork", "dance", "dancing", "concert", "guitar", "piano", "drum", "dj", "woman hair wind"],
}


def blacklist(niche):
    return BLACKLIST_COMMON + BLACKLIST_NICHE.get(niche or "christianisme", [])


def niche_of(preset):
    return (PRESETS.get(preset) or {}).get("niche", "christianisme")
