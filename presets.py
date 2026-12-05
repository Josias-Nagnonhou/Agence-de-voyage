"""Styles prêts à l'emploi (niche chrétienne)."""

PRESETS = {
    "matin": {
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
        "label": "Histoire biblique",
        "desc": "Désert, ruines antiques, paysages du Moyen-Orient",
        "mood": "ancient times, bible history, desert, ancient cities, epic, timeless",
        "grade": "cinema",
        "queries": ["desert sand dunes", "ancient ruins", "old parchment scroll", "middle east landscape",
                    "shepherd sheep field", "dramatic mountains clouds", "ancient stone city",
                    "jerusalem old city", "olive trees", "sea of galilee", "camel desert caravan",
                    "starry desert night"],
    },
}

GRADES = {
    "aucun": "",
    "chaud": "lutyuv=u='val-5':v='val+6',eq=contrast=1.04:saturation=1.08:brightness=0.01",
    "nuit": "lutyuv=u='val+7':v='val-3',eq=contrast=1.05:saturation=0.9:brightness=-0.03",
    "or": "lutyuv=u='val-8':v='val+7',eq=contrast=1.06:saturation=1.1",
    "dramatique": "eq=contrast=1.12:saturation=0.88:brightness=-0.02,lutyuv=u='val+3'",
    "cinema": "lutyuv=u='val-4':v='val+4',eq=contrast=1.08:saturation=0.95",
}

GRADE_LABELS = {"aucun": "Aucun (couleurs d'origine)", "chaud": "Chaud (matin)", "nuit": "Bleu nuit (soir)",
                "or": "Doré (adoration)", "dramatique": "Dramatique (combat)", "cinema": "Cinéma (histoire)"}

# Mots à éviter dans les vidéos (titre/tags) pour une chaîne chrétienne
BLACKLIST = ["halloween", "zombie", "bikini", "beer", "party", "nightclub", "horror", "skull", "witch",
             "sexy", "lingerie", "alcohol", "wine", "cocktail", "cigarette", "smoking", "gun", "weapon",
             "blood", "buddha", "buddhist", "hindu", "mosque", "islam", "ramadan", "occult", "satan",
             "demon", "devil", "tarot", "ouija", "drunk", "casino", "money cash", "tattoo", "underwear",
             "swimsuit", "kiss", "couple bed", "logo", "text animation", "lower third", "green screen",
             "chroma", "mockup", "countdown", "christmas sale", "black friday"]
