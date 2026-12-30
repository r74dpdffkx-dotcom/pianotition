#!/usr/bin/env python3
"""
Compile classical solo piano scores from Humdrum (**kern), MuseScore 3 (.mscx),
and MusicXML (.mxl/.musicxml) sources into a canonical compact binary pack:
  - ./data/scores.pack
  - ./data/scores.idx.json
  - ./data/catalog.json.gz
"""
import gzip
import hashlib
import io
import json
import math
import pathlib
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone

DIVISIONS = 48  # ticks per quarter note (exact for 8th/16th/32nd/triplets/dots)
FLAG_TIE_START = 1
FLAG_TIE_STOP = 2
FLAG_GRACE = 4
FLAG_STACCATO = 8
FLAG_ACCENT = 16
FLAG_TENUTO = 32
FLAG_FERMATA = 64
FLAG_DOTTED = 128
FLAG_DOUBLE_DOTTED = 256

STEP_CHARS = "CDEFGAB"
STEP_TO_IDX = {c: i for i, c in enumerate(STEP_CHARS)}
STEP_TO_SEMI = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
FIFTHS_MAJOR_FR = {
    -7: "do♭ majeur", -6: "sol♭ majeur", -5: "ré♭ majeur", -4: "la♭ majeur",
    -3: "mi♭ majeur", -2: "si♭ majeur", -1: "fa majeur", 0: "do majeur",
    1: "sol majeur", 2: "ré majeur", 3: "la majeur", 4: "mi majeur",
    5: "si majeur", 6: "fa♯ majeur", 7: "do♯ majeur",
}
FIFTHS_MINOR_FR = {
    -7: "la♭ mineur", -6: "mi♭ mineur", -5: "si♭ mineur", -4: "fa mineur",
    -3: "do mineur", -2: "sol mineur", -1: "ré mineur", 0: "la mineur",
    1: "mi mineur", 2: "si mineur", 3: "fa♯ mineur", 4: "do♯ mineur",
    5: "sol♯ mineur", 6: "ré♯ mineur", 7: "la♯ mineur",
}

PIANO_YEARS_MAP = {
    1: "1re année",
    2: "2e année",
    3: "3e année",
    4: "4e année",
    5: "5–6 ans",
    6: "5–6 ans",
    7: "7–8 ans",
    8: "9+ ans",
    9: "9+ ans",
}

COMPOSER_INFO = {
    "bach": ("Johann Sebastian Bach", "Baroque"),
    "cpe_bach": ("Carl Philipp Emanuel Bach", "Classique"),
    "jc_bach": ("Johann Christian Bach", "Classique"),
    "wf_bach": ("Wilhelm Friedemann Bach", "Baroque"),
    "mozart": ("Wolfgang Amadeus Mozart", "Classique"),
    "beethoven": ("Ludwig van Beethoven", "Classique"),
    "chopin": ("Frédéric Chopin", "Romantique"),
    "debussy": ("Claude Debussy", "Impressionniste"),
    "scarlatti": ("Domenico Scarlatti", "Baroque"),
    "haydn": ("Joseph Haydn", "Classique"),
    "liszt": ("Franz Liszt", "Romantique"),
    "schubert": ("Franz Schubert", "Romantique"),
    "schumann": ("Robert Schumann", "Romantique"),
    "brahms": ("Johannes Brahms", "Romantique"),
    "grieg": ("Edvard Grieg", "Romantique"),
    "tchaikovsky": ("Piotr Ilitch Tchaïkovski", "Romantique"),
    "rachmaninoff": ("Sergueï Rachmaninov", "Romantique"),
    "ravel": ("Maurice Ravel", "Impressionniste"),
    "handel": ("Georg Friedrich Haendel", "Baroque"),
    "couperin": ("François Couperin", "Baroque"),
    "rameau": ("Jean-Philippe Rameau", "Baroque"),
    "satie": ("Erik Satie", "Moderne"),
    "mendelssohn": ("Felix Mendelssohn", "Romantique"),
    "joplin": ("Scott Joplin", "Ragtime"),
    "scriabin": ("Alexandre Scriabine", "Romantique"),
    "czerny": ("Carl Czerny", "Classique"),
    "burgmuller": ("Friedrich Burgmüller", "Romantique"),
    "clementi": ("Muzio Clementi", "Classique"),
    "kuhlau": ("Friedrich Kuhlau", "Classique"),
    "hummel": ("Johann Nepomuk Hummel", "Classique"),
    "bartok": ("Béla Bartók", "Moderne"),
    "medtner": ("Nikolaï Medtner", "Romantique"),
    "dvorak": ("Antonín Dvořák", "Romantique"),
    "prokofiev": ("Sergueï Prokofiev", "Moderne"),
    "albeniz": ("Isaac Albéniz", "Romantique"),
    "granados": ("Enrique Granados", "Romantique"),
    "faure": ("Gabriel Fauré", "Romantique"),
    "mussorgsky": ("Modeste Moussorgski", "Romantique"),
    "saint-saens": ("Camille Saint-Saëns", "Romantique"),
    "poulenc": ("Francis Poulenc", "Moderne"),
    "vivaldi": ("Antonio Vivaldi", "Baroque"),
    "pachelbel": ("Johann Pachelbel", "Baroque"),
    "purcell": ("Henry Purcell", "Baroque"),
    "sweelinck": ("Jan Pieterszoon Sweelinck", "Renaissance"),
    "frescobaldi": ("Girolamo Frescobaldi", "Baroque"),
    "kozeluh": ("Leopold Koželuch", "Classique"),
    "diabelli": ("Anton Diabelli", "Classique"),
    "field": ("John Field", "Romantique"),
    "heller": ("Stephen Heller", "Romantique"),
    "gurlitt": ("Cornelius Gurlitt", "Romantique"),
    "kullak": ("Theodor Kullak", "Romantique"),
    "moszkowski": ("Moritz Moszkowski", "Romantique"),
    "godowsky": ("Leopold Godowsky", "Romantique"),
    "alkan": ("Charles-Valentin Alkan", "Romantique"),
    "kabalevsky": ("Dmitri Kabalevski", "Moderne"),
    "shostakovich": ("Dmitri Chostakovitch", "Moderne"),
    "gershwin": ("George Gershwin", "Moderne"),
    "elgar": ("Edward Elgar", "Romantique"),
    "sibelius": ("Jean Sibelius", "Romantique"),
    "paderewski": ("Ignacy Jan Paderewski", "Romantique"),
    "szymanowski": ("Karol Szymanowski", "Moderne"),
    "oginski": ("Michał Kleofas Ogiński", "Classique"),
    "moniuszko": ("Stanisław Moniuszko", "Romantique"),
    "kurpinski": ("Karol Kurpiński", "Classique"),
    "elsner": ("Józef Elsner", "Classique"),
    "gottschalk": ("Louis Moreau Gottschalk", "Romantique"),
    "glinka": ("Mikhaïl Glinka", "Romantique"),
    "balakirev": ("Mili Balakirev", "Romantique"),
    "borodin": ("Alexandre Borodine", "Romantique"),
    "rimsky": ("Nikolaï Rimski-Korsakov", "Romantique"),
    "gluck": ("Christoph Willibald Gluck", "Classique"),
    "duss": ("Jan Ladislav Dussek", "Classique"),
    "petzold": ("Christian Petzold", "Baroque"),
    "telemann": ("Georg Philipp Telemann", "Baroque"),
    "buxtehude": ("Dietrich Buxtehude", "Baroque"),
    "byrd": ("William Byrd", "Renaissance"),
    "franck": ("César Franck", "Romantique"),
    "wagner": ("Richard Wagner", "Romantique"),
    "verdi": ("Giuseppe Verdi", "Romantique"),
    "mahler": ("Gustav Mahler", "Romantique"),
    "strauss": ("Johann Strauss II", "Romantique"),
    "holst": ("Gustav Holst", "Moderne"),
    "chabrier": ("Emmanuel Chabrier", "Romantique"),
    "weber": ("Carl Maria von Weber", "Romantique"),
    "thalberg": ("Sigismond Thalberg", "Romantique"),
    "busoni": ("Ferruccio Busoni", "Moderne"),
    "reger": ("Max Reger", "Romantique"),
    "wolf": ("Hugo Wolf", "Romantique"),
    "spindler": ("Fritz Spindler", "Romantique"),
    "beyer": ("Ferdinand Beyer", "Romantique"),
    "streabbog": ("Jean-Louis Gobbaerts (Streabbog)", "Romantique"),
    "lemoine": ("Henry Lemoine", "Classique"),
    "berens": ("Hermann Berens", "Romantique"),
    "hanon": ("Charles-Louis Hanon", "Romantique"),
    "duvernoy": ("Jean-Baptiste Duvernoy", "Romantique"),
    "lully": ("Jean-Baptiste Lully", "Baroque"),
    "soler": ("Antonio Soler", "Classique"),
    "cimarosa": ("Domenico Cimarosa", "Classique"),
    "boccherini": ("Luigi Boccherini", "Classique"),
    "paradies": ("Pietro Domenico Paradies", "Baroque"),
    "zipoli": ("Domenico Zipoli", "Baroque"),
    "daquin": ("Louis-Claude Daquin", "Baroque"),
    "balbastre": ("Claude Balbastre", "Baroque"),
    "marcello": ("Benedetto Marcello", "Baroque"),
    "tartini": ("Giuseppe Tartini", "Baroque"),
    "corelli": ("Arcangelo Corelli", "Baroque"),
    "albinoni": ("Tomaso Albinoni", "Baroque"),
    "czibulka": ("Alphons Czibulka", "Romantique"),
    "macdowell": ("Edward MacDowell", "Romantique"),
    "respighi": ("Ottorino Respighi", "Moderne"),
    "villa-lobos": ("Heitor Villa-Lobos", "Moderne"),
    "stravinsky": ("Igor Stravinsky", "Moderne"),
    "schoenberg": ("Arnold Schönberg", "Moderne"),
    "berger": ("Ludwig Berger", "Classique"),
    "lyadov": ("Anatoli Liadov", "Romantique"),
    "rubinstein": ("Anton Rubinstein", "Romantique"),
    "glazunov": ("Alexandre Glazounov", "Romantique"),
    "arenski": ("Anton Arenski", "Romantique"),
    "dohnanyi": ("Ernő Dohnányi", "Romantique"),
    "noskowski": ("Zygmunt Noskowski", "Romantique"),
    "zarębski": ("Juliusz Zarębski", "Romantique"),
    "wieniawski": ("Józef Wieniawski", "Romantique"),
    "lessel": ("Franciszek Lessel", "Classique"),
    "szym": ("Maria Szymanowska", "Romantique"),
}

UNKNOWN_BLOCKLIST = {
    "", "unknown", "traditional", "anonymous", "anon", "me", "myself", "user",
    "test", "arrangement", "arranger", "various", "author", "composer", "none",
}

NON_PIANO_WORDS = re.compile(
    r"\b(guitar|guitare|ukulele|violin|violon|viola|alto|cello|violoncello|bass|contrabass|"
    r"double bass|flute|flûte|oboe|hautbois|clarinet|clarinette|bassoon|sax|saxophone|trumpet|"
    r"trompette|horn|cor|trombone|tuba|harp|harpe|organ|orgue|choir|chorus|vocal|voice|voix|"
    r"soprano|mezzo|tenor|baritone|lute|luth|mandolin|banjo|drum|percussion|accordion|accordéon|"
    r"recorder|string quartet|quartet|quintet|symphony orchestra|full orchestra|marimba|xylophone|"
    r"vibraphone|bagpipe|harmonica|ocarina|fiddle|concertina)\b",
    re.I,
)

PIANO_WORDS = re.compile(
    r"\b(piano|pianoforte|fortepiano|grand piano|upright|klavier|clavier|harpsichord|clavecin|"
    r"cembalo|clavichord|clavicorde|keyboard|clavinova|felt piano|electric piano|spinet|virginal|"
    r"pno|rh|lh|right hand|left hand|treble|bass|m\.d\.|m\.g\.|main droite|main gauche)\b",
    re.I,
)

REJECT_TITLE_WORDS = re.compile(
    r"\b(pokemon|zelda|mario|minecraft|undertale|anime|naruto|ghibli|disney|frozen|star wars|"
    r"harry potter|pirates of the caribbean|interstellar|inception|hans zimmer|ludovico|einaudi|"
    r"yiruma|river flows|comptine|tiersen|beatles|queen|coldplay|adele|billie eilish|taylor swift|"
    r"k-?pop|j-?pop|bts|studio|exercise|scale|arpeggio|warm[- ]?up|sight[- ]?reading|chord progression|"
    r"boogie|blues lick|jazz lick|rickroll|megalovania|touhou|genshin|final fantasy|kingdom hearts|"
    r"hollow knight|attack on titan|jojo|one piece|dragon ball|evangelion|spirited away|howl|"
    r"totoro|ponyo|titanic|lotr|lord of the rings|game of thrones|skyrim|sonic|tetris|fnaf|"
    r"guitar solo|arr\.?\s*(?:for\s*)?guitar|for\s+violin|for\s+flute|for\s+cello|for\s+clarinet|"
    r"for\s+trumpet|for\s+sax|for\s+harp|for\s+organ|for\s+choir|for\s+voice|easy guitar|"
    r"b\.?w\.?v\.?\s*10\d\d.*guitar|violin\s+sonata.*solo|voice\s+and\s+piano|soprano\s+and)\b",
    re.I,
)

def strip_accents(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))

def slugify(s: str) -> str:
    s = strip_accents(s).lower()
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s[:72] or "piece"

def normalize_composer(raw: str, hint: str = "") -> tuple[str, str]:
    txt = f"{raw or ''} {hint or ''}".strip()
    low = strip_accents(txt).lower()
    # Specific Bach family checks before generic Bach
    if any(k in low for k in ["carl philipp emanuel", "c. p. e. bach", "c.p.e. bach", "cpe bach", "c.p.e."]):
        return COMPOSER_INFO["cpe_bach"]
    if any(k in low for k in ["johann christian bach", "j. c. bach", "j.c. bach", "jc bach"]):
        return COMPOSER_INFO["jc_bach"]
    if any(k in low for k in ["wilhelm friedemann", "w. f. bach", "w.f. bach", "wf bach"]):
        return COMPOSER_INFO["wf_bach"]
    if "maria szymanowska" in low or "szymanowska" in low:
        return ("Maria Szymanowska", "Romantique")
    if "clara schumann" in low or "clara wieck" in low:
        return ("Clara Schumann", "Romantique")
    if "fanny mendelssohn" in low or "hensel" in low:
        return ("Fanny Mendelssohn", "Romantique")
    if "johann sebastian" in low or "j.s. bach" in low or "j. s. bach" in low or re.search(r"\bbach\b", low):
        return COMPOSER_INFO["bach"]
    if "mozart" in low:
        return COMPOSER_INFO["mozart"]
    if "beethoven" in low:
        return COMPOSER_INFO["beethoven"]
    if "chopin" in low:
        return COMPOSER_INFO["chopin"]
    if "debussy" in low:
        return COMPOSER_INFO["debussy"]
    if "scarlatti" in low:
        return COMPOSER_INFO["scarlatti"]
    if "haydn" in low:
        return COMPOSER_INFO["haydn"]
    if "liszt" in low:
        return COMPOSER_INFO["liszt"]
    if "schubert" in low:
        return COMPOSER_INFO["schubert"]
    if "schumann" in low:
        return COMPOSER_INFO["schumann"]
    if "brahms" in low:
        return COMPOSER_INFO["brahms"]
    if "grieg" in low:
        return COMPOSER_INFO["grieg"]
    if "tchaikovsky" in low or "tschaik" in low or "czayk" in low or "tchaik" in low:
        return COMPOSER_INFO["tchaikovsky"]
    if "rachmanin" in low or "rahmanin" in low:
        return COMPOSER_INFO["rachmaninoff"]
    if "ravel" in low:
        return COMPOSER_INFO["ravel"]
    if "handel" in low or "haendel" in low:
        return COMPOSER_INFO["handel"]
    if "couperin" in low:
        return COMPOSER_INFO["couperin"]
    if "rameau" in low:
        return COMPOSER_INFO["rameau"]
    if "satie" in low:
        return COMPOSER_INFO["satie"]
    if "mendelssohn" in low:
        return COMPOSER_INFO["mendelssohn"]
    if "joplin" in low:
        return COMPOSER_INFO["joplin"]
    if "scriabin" in low or "skrjabin" in low or "scriabine" in low:
        return COMPOSER_INFO["scriabin"]
    if "czerny" in low:
        return COMPOSER_INFO["czerny"]
    if "burgm" in low:
        return COMPOSER_INFO["burgmuller"]
    if "clementi" in low:
        return COMPOSER_INFO["clementi"]
    if "kuhlau" in low:
        return COMPOSER_INFO["kuhlau"]
    if "hummel" in low:
        return COMPOSER_INFO["hummel"]
    if "bartok" in low:
        return COMPOSER_INFO["bartok"]
    if "medtner" in low:
        return COMPOSER_INFO["medtner"]
    if "dvorak" in low:
        return COMPOSER_INFO["dvorak"]
    if "prokofiev" in low or "prokofieff" in low:
        return COMPOSER_INFO["prokofiev"]
    if "albeniz" in low:
        return COMPOSER_INFO["albeniz"]
    if "granados" in low:
        return COMPOSER_INFO["granados"]
    if "faure" in low:
        return COMPOSER_INFO["faure"]
    if "mussorg" in low or "moussorg" in low:
        return COMPOSER_INFO["mussorgsky"]
    if "saint-saens" in low or "saint saens" in low:
        return COMPOSER_INFO["saint-saens"]
    if "poulenc" in low:
        return COMPOSER_INFO["poulenc"]
    if "vivaldi" in low:
        return COMPOSER_INFO["vivaldi"]
    if "pachelbel" in low:
        return COMPOSER_INFO["pachelbel"]
    if "purcell" in low:
        return COMPOSER_INFO["purcell"]
    if "sweelinck" in low:
        return COMPOSER_INFO["sweelinck"]
    if "frescobaldi" in low:
        return COMPOSER_INFO["frescobaldi"]
    if "kozelu" in low or "kozeluch" in low:
        return COMPOSER_INFO["kozeluh"]
    if "diabelli" in low:
        return COMPOSER_INFO["diabelli"]
    if "dussek" in low:
        return COMPOSER_INFO["duss"]
    if "paderewski" in low:
        return COMPOSER_INFO["paderewski"]
    if "szymanowski" in low:
        return COMPOSER_INFO["szymanowski"]
    if "oginski" in low:
        return COMPOSER_INFO["oginski"]
    if "moniuszko" in low:
        return COMPOSER_INFO["moniuszko"]
    if "kurpinski" in low:
        return COMPOSER_INFO["kurpinski"]
    if "elsner" in low:
        return COMPOSER_INFO["elsner"]
    if "petzold" in low or "petzholt" in low:
        return COMPOSER_INFO["petzold"]
    if "telemann" in low:
        return COMPOSER_INFO["telemann"]
    if "buxtehude" in low:
        return COMPOSER_INFO["buxtehude"]
    if "byrd" in low:
        return COMPOSER_INFO["byrd"]
    if "franck" in low:
        return COMPOSER_INFO["franck"]
    if "elgar" in low:
        return COMPOSER_INFO["elgar"]
    if "sibelius" in low:
        return COMPOSER_INFO["sibelius"]
    if "holst" in low:
        return COMPOSER_INFO["holst"]
    if "gershwin" in low:
        return COMPOSER_INFO["gershwin"]
    if "chabrier" in low:
        return COMPOSER_INFO["chabrier"]
    if "weber" in low:
        return COMPOSER_INFO["weber"]
    if "soler" in low:
        return COMPOSER_INFO["soler"]
    if "cimarosa" in low:
        return COMPOSER_INFO["cimarosa"]
    if "boccherini" in low:
        return COMPOSER_INFO["boccherini"]
    if "paradies" in low or "paradisi" in low:
        return COMPOSER_INFO["paradies"]
    if "zipoli" in low:
        return COMPOSER_INFO["zipoli"]
    if "daquin" in low:
        return COMPOSER_INFO["daquin"]
    if "gottschalk" in low:
        return COMPOSER_INFO["gottschalk"]
    if "glinka" in low:
        return COMPOSER_INFO["glinka"]
    if "balakirev" in low:
        return COMPOSER_INFO["balakirev"]
    if "borodin" in low:
        return COMPOSER_INFO["borodin"]
    if "rimsky" in low:
        return COMPOSER_INFO["rimsky"]
    if "shostakovich" in low or "chostakovitch" in low:
        return COMPOSER_INFO["shostakovich"]
    if "kabalevsky" in low:
        return COMPOSER_INFO["kabalevsky"]
    if "moszkowski" in low:
        return COMPOSER_INFO["moszkowski"]
    if "alkan" in low:
        return COMPOSER_INFO["alkan"]
    if "godowsky" in low:
        return COMPOSER_INFO["godowsky"]
    if "heller" in low:
        return COMPOSER_INFO["heller"]
    if "gurlitt" in low:
        return COMPOSER_INFO["gurlitt"]
    if "kullak" in low:
        return COMPOSER_INFO["kullak"]
    if "field" in low and ("john" in low or "nocturne" in hint.lower()):
        return COMPOSER_INFO["field"]
    if "macdowell" in low:
        return COMPOSER_INFO["macdowell"]
    if "villa-lobos" in low or "villa lobos" in low:
        return COMPOSER_INFO["villa-lobos"]
    if "stravinsky" in low:
        return COMPOSER_INFO["stravinsky"]
    if "schoenberg" in low or "schonberg" in low:
        return COMPOSER_INFO["schoenberg"]
    if "lyadov" in low or "liadov" in low:
        return COMPOSER_INFO["lyadov"]
    if "rubinstein" in low:
        return COMPOSER_INFO["rubinstein"]
    if "glazunov" in low:
        return COMPOSER_INFO["glazunov"]
    if "arenski" in low or "arensky" in low:
        return COMPOSER_INFO["arenski"]
    if "dohnanyi" in low:
        return COMPOSER_INFO["dohnanyi"]
    if "noskowski" in low:
        return COMPOSER_INFO["noskowski"]
    if "wieniawski" in low:
        return COMPOSER_INFO["wieniawski"]
    if "lessel" in low:
        return COMPOSER_INFO["lessel"]
    if "lully" in low:
        return COMPOSER_INFO["lully"]
    if "corelli" in low:
        return COMPOSER_INFO["corelli"]
    if "marcello" in low:
        return COMPOSER_INFO["marcello"]
    if "tartini" in low:
        return COMPOSER_INFO["tartini"]
    if "albinoni" in low:
        return COMPOSER_INFO["albinoni"]
    if "wagner" in low:
        return COMPOSER_INFO["wagner"]
    if "verdi" in low:
        return COMPOSER_INFO["verdi"]
    if "mahler" in low:
        return COMPOSER_INFO["mahler"]
    if "strauss" in low:
        return COMPOSER_INFO["strauss"]
    if "reger" in low:
        return COMPOSER_INFO["reger"]
    if "busoni" in low:
        return COMPOSER_INFO["busoni"]
    if "thalberg" in low:
        return COMPOSER_INFO["thalberg"]
    if "spindler" in low:
        return COMPOSER_INFO["spindler"]
    if "duvernoy" in low:
        return COMPOSER_INFO["duvernoy"]
    if "beyer" in low:
        return COMPOSER_INFO["beyer"]
    if "lemoine" in low:
        return COMPOSER_INFO["lemoine"]
    if "berens" in low:
        return COMPOSER_INFO["berens"]
    if "hanon" in low:
        return COMPOSER_INFO["hanon"]
    if "streabbog" in low or "gobbaerts" in low:
        return COMPOSER_INFO["streabbog"]
    if "czibulka" in low:
        return COMPOSER_INFO["czibulka"]
    if "gluck" in low:
        return COMPOSER_INFO["gluck"]

    # Try checking matching dictionary keys on raw cleaned name
    clean = re.sub(r"\([^)]*\)", "", raw or "").strip()
    clean = re.sub(r"\s+", " ", clean)
    if "," in clean:
        parts = [p.strip() for p in clean.split(",", 1)]
        if len(parts) == 2 and parts[0] and parts[1] and len(parts[1]) < 35:
            clean = f"{parts[1]} {parts[0]}"
    if clean.lower() in UNKNOWN_BLOCKLIST or len(clean) < 3 or len(clean) > 48:
        return ("", "Classique")
    return (clean, "Classique")

def infer_form(title: str, source_hint: str = "") -> str:
    t = strip_accents(f"{title} {source_hint}").lower()
    patterns = [
        (r"pr[eé]lude.*fugue|well[- ]?tempered|wtc", "Prélude et fugue"),
        (r"\bprelude|praeludium", "Prélude"),
        (r"\bfugu|fuga|ricercar|canzona|contrapunct", "Fugue"),
        (r"\binvention", "Invention"),
        (r"\bsinfonia", "Sinfonia"),
        (r"\bchorale?|choral\b", "Choral"),
        (r"\bsonatin", "Sonatine"),
        (r"\bsonat", "Sonate"),
        (r"\bvariation|goldberg|diabelli|var\.\s*\d", "Variations"),
        (r"\bpartita", "Partita"),
        (r"\bsuite|allemande|courante|sarabande|gigue|bourr[eé]e|gavotte|passepied|loure|air\b", "Suite"),
        (r"\btoccata", "Toccata"),
        (r"\bfantas|fantai", "Fantaisie"),
        (r"\betude|study|school of velocity|czerny", "Étude"),
        (r"\bnocturn", "Nocturne"),
        (r"\bmazurk", "Mazurka"),
        (r"\bpolonais|polacc", "Polonaise"),
        (r"\bvalse|waltz|walzer", "Valse"),
        (r"\bballad", "Ballade"),
        (r"\bscherz", "Scherzo"),
        (r"\bimpromptu", "Impromptu"),
        (r"\brond[oa]", "Rondo"),
        (r"\bbagatelle|fur elise|elise", "Bagatelle"),
        (r"\bminuet|menuet", "Menuet"),
        (r"\bcontredans|ecossaise|deutsche|german dance|tanz|landler|galop|polka", "Danse"),
        (r"\brhapsod", "Rhapsodie"),
        (r"\barabesq", "Arabesque"),
        (r"\bgymnop|gnossien", "Pièce de caractère"),
        (r"\brag\b|ragtime|cakewalk|two[- ]?step|march\b|marche", "Ragtime / Marche"),
        (r"\bcanon|kanon", "Canon"),
        (r"\bconcerto", "Concerto"),
        (r"\bintermezzo|capriccio|moment musical|romance|elegie|barcarolle|berceuse|serenade|humoresk", "Pièce lyrique"),
        (r"\bpiece|klavierstuck|lyric|album|kinderszenen|silhouette|tale|skazk|saison|season", "Pièce de caractère"),
    ]
    for pat, label in patterns:
        if re.search(pat, t):
            return label
    return "Pièce pour piano"

def extract_catalog(text: str) -> str:
    m = re.search(r"\b(BWV\s*\d+[a-z]?|K\.?\s*\d+[a-z]?|KV\.?\s*\d+[a-z]?|WoO\s*\d+|Op\.?\s*\d+(?:\s*(?:No\.?|n°)\s*\d+)?|D\.?\s*\d+|S\.?\s*\d+|L\.?\s*\d+|Wq\.?\s*\d+|HWV\s*\d+|Hob\.?\s*[XVI]+[:/\s]*\d+|B\.?\s*\d+|BI\s*\d+)\b", text, re.I)
    if not m:
        return ""
    val = re.sub(r"\s+", " ", m.group(1)).strip()
    val = re.sub(r"^bwv", "BWV", val, flags=re.I)
    val = re.sub(r"^kv\.?", "K.", val, flags=re.I)
    val = re.sub(r"^k\.?\s*", "K. ", val, flags=re.I)
    val = re.sub(r"^op\.?\s*", "Op. ", val, flags=re.I)
    val = re.sub(r"^woo", "WoO", val, flags=re.I)
    val = re.sub(r"^hwv", "HWV", val, flags=re.I)
    val = re.sub(r"^wq\.?", "Wq.", val, flags=re.I)
    return val

def key_label_fr(fifths: int, mode: str = "major") -> str:
    fifths = max(-7, min(7, int(fifths)))
    if mode and "min" in mode.lower():
        return FIFTHS_MINOR_FR.get(fifths, "la mineur")
    return FIFTHS_MAJOR_FR.get(fifths, "do majeur")

def compute_difficulty_and_tempo(measures, title: str, composer: str, catalog: str, declared_bpm: int | None):
    notes = []
    total_ticks = 0
    for m in measures:
        time_num, time_den = m.get("time", [4, 4])
        m_len = max(DIVISIONS, int(round(DIVISIONS * 4 * time_num / max(1, time_den))))
        for n in m["notes"]:
            if not (n[8] & FLAG_GRACE):
                notes.append((total_ticks + n[2], n[0], n[3], n[4], n[7]))
        total_ticks += m_len

    quarters = max(1.0, total_ticks / DIVISIONS)
    bpm = declared_bpm if (declared_bpm and 32 <= declared_bpm <= 220) else 0
    t_low = strip_accents(f"{title} {catalog}").lower()
    if bpm == 0:
        if any(w in t_low for w in ["adagio", "largo", "lento", "grave"]):
            bpm = 58
        elif any(w in t_low for w in ["andante", "sarabande", "nocturne", "gymnop", "clair de lune", "choral"]):
            bpm = 74
        elif any(w in t_low for w in ["moderato", "allegretto", "menuet", "minuet", "impromptu", "arabesque", "rag"]):
            bpm = 104
        elif any(w in t_low for w in ["presto", "vivace", "allegro", "scherzo", "toccata", "etude", "gigue"]):
            bpm = 132
        else:
            bpm = 96
    bpm = int(max(38, min(208, round(bpm))))
    duration_sec = max(8, int(round(quarters * 60.0 / bpm)))

    if not notes:
        return 3, "3e année", bpm, duration_sec

    # Group by onset tick and staff
    rh_onsets = defaultdict(list)
    lh_onsets = defaultdict(list)
    all_onsets = set()
    subdiv_set = set()
    acc_count = 0
    min_dur = DIVISIONS * 4
    for t, st, dur, midi, acc in notes:
        all_onsets.add(t)
        if st == 1:
            rh_onsets[t].append(midi)
        else:
            lh_onsets[t].append(midi)
        if acc is not None and acc != 0:
            acc_count += 1
        if dur > 0 and dur < min_dur:
            min_dur = dur
        subdiv_set.add(t % DIVISIONS)

    nps = len(notes) / max(10.0, duration_sec)
    ops = len(all_onsets) / max(10.0, duration_sec)
    max_poly = max(len(rh_onsets.get(t, [])) + len(lh_onsets.get(t, [])) for t in all_onsets)
    avg_poly = len(notes) / max(1, len(all_onsets))

    max_span = 0
    wide_chords = 0
    for d in (rh_onsets, lh_onsets):
        for ps in d.values():
            if len(ps) >= 2:
                sp = max(ps) - min(ps)
                if sp > max_span:
                    max_span = sp
                if sp >= 12:
                    wide_chords += 1

    # Hand independence: distinct onset ticks in RH and LH
    rh_only = len(set(rh_onsets.keys()) - set(lh_onsets.keys()))
    lh_only = len(set(lh_onsets.keys()) - set(rh_onsets.keys()))
    both = len(set(rh_onsets.keys()) & set(lh_onsets.keys()))
    indep = (rh_only + lh_only) / max(1, rh_only + lh_only + both)

    # Melodic leaps in RH
    rh_sorted = sorted(rh_onsets.items())
    big_leaps = 0
    for i in range(1, len(rh_sorted)):
        if abs(max(rh_sorted[i][1]) - max(rh_sorted[i - 1][1])) >= 10:
            big_leaps += 1
    leap_ratio = big_leaps / max(1, len(rh_sorted))

    acc_ratio = acc_count / max(1, len(notes))
    subdiv_score = min(1.5, len(subdiv_set) / 8.0)

    # Quantitative Henle-like score (1.0 .. 9.0)
    raw = (
        1.0
        + min(3.4, nps * 0.42)
        + min(1.2, ops * 0.22)
        + min(1.0, (avg_poly - 1.0) * 0.35)
        + min(0.9, max(0, max_span - 7) * 0.08)
        + min(0.7, (wide_chords / max(1, len(all_onsets))) * 4.5)
        + min(0.8, indep * 0.9)
        + min(0.7, leap_ratio * 2.8)
        + min(0.6, acc_ratio * 2.6)
        + subdiv_score * 0.4
        + (0.45 if min_dur <= 12 else 0.0)
        + (0.5 if len(measures) >= 120 else (0.2 if len(measures) >= 50 else 0.0))
    )

    # Musicological anchor adjustments for iconic works
    comp_l = strip_accents(composer).lower()
    if "bach" in comp_l and "cpe" not in comp_l and "christian" not in comp_l and "friedemann" not in comp_l:
        if "anna magdalena" in t_low or "bwv anh" in t_low or "minuet" in t_low or "menuet" in t_low:
            raw = min(raw, 2.3)
        elif re.search(r"bwv\s*9(2[4-9]|3[0-9]|4[0-3]|99)", t_low) or "little prelude" in t_low or "petit prelude" in t_low:
            raw = max(1.8, min(raw, 3.2))
        elif "invention" in t_low:
            raw = max(3.2, min(raw, 4.6))
        elif "sinfonia" in t_low:
            raw = max(4.5, min(raw, 5.8))
        elif "choral" in t_low:
            raw = max(2.4, min(raw, 4.2))
        elif "wtc" in t_low or "well-tempered" in t_low or "clavier bien tempere" in t_low:
            if "bwv 846" in t_low and "prelude" in t_low:
                raw = 2.6
            elif "fugue" in t_low or "fuga" in t_low:
                raw = max(5.6, min(raw, 7.6))
            else:
                raw = max(4.5, min(raw, 6.8))
        elif "art of the fugue" in t_low or "art de la fugue" in t_low:
            raw = max(5.5, min(raw, 8.2))
    elif "satie" in comp_l and ("gymnop" in t_low or "gnossien" in t_low):
        raw = 2.2
    elif "burgm" in comp_l and "100" in t_low:
        raw = max(1.6, min(raw, 3.4))
    elif "beethoven" in comp_l:
        if "elise" in t_low:
            raw = 3.6
        elif "sonata" in t_low or "sonate" in t_low:
            if "op. 49" in t_low or "no. 19" in t_low or "no. 20" in t_low:
                raw = max(3.0, min(raw, 4.2))
            elif "27" in t_low and "no. 2" in t_low and ("1" in t_low or "adagio" in t_low):
                raw = 4.8
            elif any(x in t_low for x in ["106", "111", "57", "53", "110"]):
                raw = max(7.5, min(raw, 9.0))
    elif "mozart" in comp_l:
        if "k. 545" in t_low or "k545" in t_low or "sonata 16" in t_low:
            raw = max(3.4, min(raw, 4.6))
        elif re.search(r"k\.?\s*15[a-z]", t_low):
            raw = max(1.2, min(raw, 2.3))
    elif "chopin" in comp_l:
        if "op. 28" in t_low and any(x in t_low for x in ["no. 4", "no. 6", "no. 7", "no. 20"]):
            raw = max(2.8, min(raw, 4.2))
        elif "ballade" in t_low or "scherzo" in t_low or "etude" in t_low:
            raw = max(7.5, min(raw, 9.0))
    elif "liszt" in comp_l and ("transcendental" in t_low or "dante" in t_low or "rhapsody" in t_low or "paganini" in t_low):
        raw = max(8.0, min(raw, 9.0))
    elif "debussy" in comp_l:
        if "clair de lune" in t_low:
            raw = 5.4
        elif "arabesque" in t_low:
            raw = 5.1
        elif "doctor gradus" in t_low:
            raw = 5.8
        elif "etude" in t_low:
            raw = max(7.8, min(raw, 9.0))
    elif "ravel" in comp_l and ("gaspard" in t_low or "alborada" in t_low or "jeux d'eau" in t_low or "miroirs" in t_low):
        raw = max(8.0, min(raw, 9.0))

    diff = max(1, min(9, int(round(raw))))
    return diff, PIANO_YEARS_MAP[diff], bpm, duration_sec

def pitch_to_midi_step_oct_acc(step_str: str, oct_val: int, alter: int) -> tuple[int, int, int]:
    st = STEP_TO_IDX.get(step_str.upper(), 0)
    midi = (oct_val + 1) * 12 + STEP_TO_SEMI[STEP_CHARS[st]] + alter
    return midi, st, oct_val

# ---------------------------------------------------------------------------
# 1. HUMDRUM **kern PARSER
# ---------------------------------------------------------------------------
KERN_KEY_RE = re.compile(r"^\*k\[([a-g#\-]*)\]$")
KERN_METER_RE = re.compile(r"^\*M(\d+)/(\d+)")
KERN_TEMPO_RE = re.compile(r"^\*MM(\d+)")
KERN_CLEF_RE = re.compile(r"^\*clef([GFC])([v]?\d)")
KERN_PITCH_RE = re.compile(r"([a-gA-G]+)([#\-n]*)")
KERN_DUR_RE = re.compile(r"^(\d+%?\d*)(\.*)")

def parse_kern_duration(tok: str) -> tuple[int, bool, bool, bool]:
    """Return (ticks, is_grace, dotted, double_dotted)."""
    if "q" in tok or "Q" in tok:
        return 12, True, False, False
    # Handle fractional/tuplet durations like 12, 24, 3, 6, 4. , 2%3
    m = re.search(r"(\d+)(?:%(\d+))?(\.*)", tok)
    if not m:
        return 0, False, False, False
    recip = int(m.group(1))
    num = int(m.group(2)) if m.group(2) else 1
    dots = len(m.group(3))
    if recip == 0:
        ticks = DIVISIONS * 8 * num  # breve
    else:
        ticks = (DIVISIONS * 4 * num) / recip
    if dots == 1:
        ticks *= 1.5
    elif dots == 2:
        ticks *= 1.75
    elif dots >= 3:
        ticks *= 1.875
    ticks_i = max(2, int(round(ticks)))
    return ticks_i, False, dots == 1, dots >= 2

def parse_kern_pitch(sub: str):
    m = KERN_PITCH_RE.search(sub)
    if not m:
        return None
    letters = m.group(1)
    accs = m.group(2)
    ch = letters[0]
    if ch.islower():
        octave = 3 + len(letters)
    else:
        octave = 4 - len(letters)
    step_ch = ch.upper()
    alter = accs.count("#") - accs.count("-")
    explicit_acc = None
    if "n" in accs:
        explicit_acc = 0
    elif alter != 0:
        explicit_acc = max(-2, min(2, alter))
    midi, step_idx, oct_v = pitch_to_midi_step_oct_acc(step_ch, octave, alter)
    return midi, step_idx, oct_v, explicit_acc, alter

def key_sig_to_fifths(sig: str) -> int:
    flats = sig.count("-")
    sharps = sig.count("#")
    if sharps > 0:
        return min(7, sharps)
    if flats > 0:
        return -min(7, flats)
    return 0

def parse_kern_file(path: pathlib.Path, source_label: str, default_composer: str = "", default_era: str = "", default_work_group: str = ""):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return None
    lines = text.splitlines()

    meta = {}
    for ln in lines:
        if ln.startswith("!!!") and ":" in ln:
            k, v = ln[3:].split(":", 1)
            meta.setdefault(k.strip(), v.strip())

    raw_comp = meta.get("COM", default_composer)
    title = meta.get("OTL", "").strip()
    omv = meta.get("OMV", "").strip()
    opr = meta.get("OPR", "").strip()
    if not title:
        title = path.stem.replace("_", " ").replace("-", " ")
    if omv and omv.lower() not in title.lower():
        title = f"{opr} — {omv}" if opr else f"{title} — {omv}"
    sct = meta.get("SCT") or meta.get("OPS") or ""
    composer, era = normalize_composer(raw_comp, f"{title} {path}")
    if not composer:
        composer = default_composer
        era = default_era or era
    if not composer:
        return None

    # Find spine header
    start_idx = None
    spine_types = []
    for i, ln in enumerate(lines):
        if ln.startswith("**"):
            spine_types = ln.split("\t")
            start_idx = i + 1
            break
    if start_idx is None:
        return None

    kern_cols = [idx for idx, t in enumerate(spine_types) if t == "**kern"]
    if not kern_cols:
        return None

    # Track active spines: list of dicts {orig_kern_idx, staff, voice, clef, tick}
    # Initially map kern_cols to staff 1 or 2
    n_kern = len(kern_cols)
    def init_staff(k_pos: int) -> int:
        if n_kern == 1:
            return 1
        if n_kern == 2:
            # Many Humdrum files put bass (staff 2) first, treble (staff 1) second!
            return 2 if k_pos == 0 else 1
        if n_kern == 4:
            # Chorales: bass, tenor, alto, soprano OR soprano, alto, tenor, bass
            return 2 if k_pos < 2 else 1
        return 2 if k_pos < (n_kern // 2) else 1

    spines = []
    for i, t in enumerate(spine_types):
        if t == "**kern":
            kp = kern_cols.index(i)
            spines.append({
                "type": "kern",
                "root": kp,
                "staff": init_staff(kp),
                "voice": 1,
                "clef": "F4" if init_staff(kp) == 2 else "G2",
                "tick": 0,
            })
        elif t == "**dynam":
            spines.append({"type": "dynam", "root": -1, "staff": 1, "voice": 1, "clef": "", "tick": 0})
        else:
            spines.append({"type": "other", "root": -1, "staff": 1, "voice": 1, "clef": "", "tick": 0})

    cur_key = 0
    cur_mode = "major"
    cur_time = [4, 4]
    declared_bpm = None
    measures = []
    cur_m = {"n": 1, "key": 0, "time": [4, 4], "clefs": ["G2", "F4"], "notes": [], "rests": [], "dynamics": []}
    m_changed_key = True
    m_changed_time = True
    m_changed_clef = True
    staff_clefs = {1: "G2", 2: "F4"}
    staff_map_explicit = False
    key_seen = False

    def flush_measure(new_num=None):
        nonlocal cur_m, m_changed_key, m_changed_time, m_changed_clef
        if cur_m["notes"] or cur_m["rests"]:
            if m_changed_key:
                cur_m["key"] = cur_key
            if m_changed_time:
                cur_m["time"] = list(cur_time)
            if m_changed_clef:
                cur_m["clefs"] = [staff_clefs[1], staff_clefs[2]]
            measures.append(cur_m)
        next_n = new_num if new_num is not None else (cur_m["n"] + 1)
        cur_m = {"n": next_n, "notes": [], "rests": [], "dynamics": []}
        m_changed_key = False
        m_changed_time = False
        m_changed_clef = False
        for sp in spines:
            sp["tick"] = 0

    for ln in lines[start_idx:]:
        if not ln or ln.startswith("!"):
            continue
        toks = ln.split("\t")
        if toks[0].startswith("*-"):
            break

        # Barline row
        if toks[0].startswith("="):
            mnum = re.search(r"(\d+)", toks[0])
            new_n = int(mnum.group(1)) if mnum else (cur_m["n"] + 1)
            if cur_m["notes"] or cur_m["rests"]:
                flush_measure(new_n)
            else:
                cur_m["n"] = new_n
                for sp in spines:
                    sp["tick"] = 0
            continue

        # Interpretation row
        if toks[0].startswith("*"):
            # Handle *^ and *v spine manipulators first
            need_rebuild = any(t in ("*^", "*v", "*+") for t in toks)
            if len(toks) == len(spines):
                for idx, tok in enumerate(toks):
                    sp = spines[idx]
                    if sp["type"] != "kern":
                        continue
                    if tok.startswith("*staff"):
                        sn = re.search(r"\d+", tok)
                        if sn:
                            v = int(sn.group(0))
                            sp["staff"] = 1 if v == 1 else 2
                            staff_map_explicit = True
                    mk = KERN_KEY_RE.match(tok)
                    if mk:
                        cur_key = key_sig_to_fifths(mk.group(1))
                        m_changed_key = True
                        key_seen = True
                    if re.match(r"^\*[a-g][#\-]?:", tok):
                        cur_mode = "minor"
                    elif re.match(r"^\*[A-G][#\-]?:", tok):
                        cur_mode = "major"
                    mm = KERN_METER_RE.match(tok)
                    if mm:
                        cur_time = [int(mm.group(1)), int(mm.group(2))]
                        m_changed_time = True
                    mt = KERN_TEMPO_RE.match(tok)
                    if mt and declared_bpm is None:
                        declared_bpm = int(mt.group(1))
                    mc = KERN_CLEF_RE.match(tok)
                    if mc:
                        cl = mc.group(1) + mc.group(2)
                        if cl.startswith("G"):
                            sp["clef"] = "G2"
                        elif cl.startswith("F"):
                            sp["clef"] = "F4"
                        else:
                            sp["clef"] = "G2" if sp["staff"] == 1 else "F4"
                        staff_clefs[sp["staff"]] = sp["clef"]
                        m_changed_clef = True

            if need_rebuild:
                new_spines = []
                i = 0
                while i < len(toks) and i < len(spines):
                    tok = toks[i]
                    if tok == "*^":
                        s1 = dict(spines[i])
                        s2 = dict(spines[i])
                        s1["voice"] = 1
                        s2["voice"] = 2
                        new_spines.extend([s1, s2])
                        i += 1
                    elif tok == "*v":
                        kept = dict(spines[i])
                        new_spines.append(kept)
                        i += 1
                        while i < len(toks) and toks[i] == "*v":
                            i += 1
                    elif tok == "*+":
                        new_spines.append(dict(spines[i]))
                        new_spines.append({"type": "other", "root": -1, "staff": 1, "voice": 1, "clef": "", "tick": 0})
                        i += 1
                    else:
                        new_spines.append(spines[i])
                        i += 1
                spines = new_spines
            continue

        # Data row
        if len(toks) != len(spines):
            # Best effort align prefix
            pass
        for idx in range(min(len(toks), len(spines))):
            tok = toks[idx].strip()
            sp = spines[idx]
            if not tok or tok == ".":
                continue
            if sp["type"] == "dynam":
                dm = re.match(r"^(ppp|pp|p|mp|mf|f|ff|fff|fp|sfz|sf)$", tok)
                if dm:
                    # find reference tick
                    ref_t = max((s["tick"] for s in spines if s["type"] == "kern"), default=0)
                    cur_m["dynamics"].append([ref_t, dm.group(1)])
                continue
            if sp["type"] != "kern":
                continue

            subtokens = tok.split()
            row_dur = 0
            for sub in subtokens:
                dur, is_grace, dotted, ddotted = parse_kern_duration(sub)
                if dur <= 0:
                    continue
                if "r" in sub:
                    cur_m["rests"].append([sp["staff"], sp["voice"], sp["tick"], dur])
                    row_dur = max(row_dur, dur)
                    continue
                pinfo = parse_kern_pitch(sub)
                if pinfo is None:
                    continue
                midi, step_idx, oct_v, exp_acc, _ = pinfo
                if midi < 21 or midi > 108:
                    continue
                flags = 0
                if "[" in sub:
                    flags |= FLAG_TIE_START
                if "]" in sub:
                    flags |= FLAG_TIE_STOP
                if "_" in sub:
                    flags |= (FLAG_TIE_START | FLAG_TIE_STOP)
                if is_grace:
                    flags |= FLAG_GRACE
                if "'" in sub:
                    flags |= FLAG_STACCATO
                if "^" in sub:
                    flags |= FLAG_ACCENT
                if "~" in sub:
                    flags |= FLAG_TENUTO
                if ";" in sub:
                    flags |= FLAG_FERMATA
                if dotted:
                    flags |= FLAG_DOTTED
                if ddotted:
                    flags |= FLAG_DOUBLE_DOTTED
                cur_m["notes"].append([sp["staff"], sp["voice"], sp["tick"], dur, midi, step_idx, oct_v, exp_acc, flags])
                if not is_grace:
                    row_dur = max(row_dur, dur)
            if row_dur > 0:
                sp["tick"] += row_dur

    if cur_m["notes"] or cur_m["rests"]:
        flush_measure()

    if len(measures) < 4:
        return None

    # For single-spine files (like WTC or inventions that split internally), ensure notes split sensibly between staves by pitch if all on staff 1
    staff_counts = Counter(n[0] for m in measures for n in m["notes"])
    if not staff_map_explicit and (staff_counts[1] == 0 or staff_counts[2] == 0):
        # Re-assign notes by median pitch / threshold C4 (60)
        for m in measures:
            for n in m["notes"]:
                n[0] = 1 if n[4] >= 60 else 2

    # Double-check chorale orientation (flip if staff 2 avg pitch > staff 1 avg pitch by > 7 semitones)
    s1_p = [n[4] for m in measures for n in m["notes"] if n[0] == 1]
    s2_p = [n[4] for m in measures for n in m["notes"] if n[0] == 2]
    if s1_p and s2_p and (sum(s2_p) / len(s2_p)) > (sum(s1_p) / len(s1_p)) + 6:
        for m in measures:
            for n in m["notes"]:
                n[0] = 2 if n[0] == 1 else 1
            for r in m["rests"]:
                r[0] = 2 if r[0] == 1 else 1

    # Strip empty dynamics
    for m in measures:
        if not m["dynamics"]:
            del m["dynamics"]

    return build_score_dict(
        composer=composer,
        era=era,
        title=title,
        catalog=sct or extract_catalog(f"{title} {path.stem}"),
        work_group=default_work_group,
        key_fifths=cur_key if key_seen else measures[0].get("key", 0),
        mode=cur_mode,
        time_sig=measures[0].get("time", [4, 4]),
        declared_bpm=declared_bpm,
        measures=measures,
        source=source_label,
        license_name="Public Domain / Research CC",
        file_stem=path.stem,
    )

# ---------------------------------------------------------------------------
# 2. MUSESCORE 3 (.mscx) PARSER
# ---------------------------------------------------------------------------
MS_DUR_MAP = {
    "long": DIVISIONS * 16,
    "breve": DIVISIONS * 8,
    "whole": DIVISIONS * 4,
    "half": DIVISIONS * 2,
    "quarter": DIVISIONS,
    "eighth": DIVISIONS // 2,
    "16th": DIVISIONS // 4,
    "32nd": DIVISIONS // 8,
    "64th": max(2, DIVISIONS // 16),
    "128th": 2,
    "measure": DIVISIONS * 4,
}

def tpc_to_step_alter(tpc: int) -> tuple[int, int]:
    """MuseScore TPC (14=C, 15=G, 13=F, 20=F#, 12=Bb)."""
    step_from_fifths = ((tpc - 14) * 4) % 7
    alter = (tpc - 13) // 7
    return step_from_fifths, max(-2, min(2, alter))

def parse_mscx_file(path: pathlib.Path, source_label: str, default_composer: str = "", default_era: str = "", default_work_group: str = ""):
    try:
        root = ET.parse(path).getroot()
    except Exception:
        return None
    score_el = root.find("Score")
    if score_el is None:
        return None

    metas = {}
    for mt in score_el.findall("metaTag"):
        name = mt.attrib.get("name", "")
        if mt.text:
            metas[name] = mt.text.strip()

    raw_comp = metas.get("composer", default_composer)
    work_title = metas.get("workTitle", "")
    mov_title = metas.get("movementTitle", "")
    mov_num = metas.get("movementNumber", "")
    if work_title and mov_title and mov_title.lower() not in work_title.lower():
        title = f"{work_title} — {mov_title}"
    else:
        title = work_title or mov_title or path.stem.replace("_reviewed", "").replace("_", " ")
    # Also check VBox text for title if missing
    if not title or title == path.stem:
        for t_el in score_el.findall(".//VBox/Text/text"):
            if t_el.text and len(t_el.text.strip()) > 2:
                title = re.sub(r"<[^>]+>", "", t_el.text).strip()
                break

    composer, era = normalize_composer(raw_comp, f"{title} {path}")
    if not composer:
        composer = default_composer
        era = default_era or era
    if not composer:
        return None

    # Only accept 2-staff solo keyboard parts
    staves_els = [s for s in score_el.findall("Staff") if s.attrib.get("id") in ("1", "2")]
    all_staff_ids = [s.attrib.get("id") for s in score_el.findall("Staff")]
    if len(all_staff_ids) < 2 or len(all_staff_ids) > 3:
        # Allow 2 staves, or 3 only if piano + hidden chord/extra staff
        if len(all_staff_ids) != 2:
            return None

    # Gather measure data merged across staff 1 and staff 2
    staff_measures_map = {}
    for s_el in staves_els:
        sid = 1 if s_el.attrib.get("id") == "1" else 2
        staff_measures_map[sid] = s_el.findall("Measure")

    m_count = max(len(v) for v in staff_measures_map.values()) if staff_measures_map else 0
    if m_count < 4:
        return None

    cur_key = 0
    cur_time = [4, 4]
    staff_clefs = {1: "G2", 2: "F4"}
    declared_bpm = None
    measures = []

    for mi in range(m_count):
        m_dict = {"n": mi + 1, "notes": [], "rests": [], "dynamics": []}
        changed_key = (mi == 0)
        changed_time = (mi == 0)
        changed_clef = (mi == 0)

        for sid in (1, 2):
            mlist = staff_measures_map.get(sid, [])
            if mi >= len(mlist):
                continue
            m_el = mlist[mi]
            voices = m_el.findall("voice")
            for vi, v_el in enumerate(voices, 1):
                tick = 0
                tuplet_ratio = 1.0
                for child in v_el:
                    tag = child.tag
                    if tag == "KeySig":
                        acc_el = child.find("accidental")
                        if acc_el is not None and acc_el.text:
                            cur_key = int(acc_el.text)
                            changed_key = True
                    elif tag == "TimeSig":
                        sn = child.findtext("sigN")
                        sd = child.findtext("sigD")
                        if sn and sd:
                            cur_time = [int(sn), int(sd)]
                            changed_time = True
                    elif tag == "Clef":
                        ct = child.findtext("concertClefType") or child.findtext("transposingClefType") or ""
                        if "F" in ct:
                            staff_clefs[sid] = "F4"
                        elif "G" in ct:
                            staff_clefs[sid] = "G2"
                        changed_clef = True
                    elif tag == "Tempo":
                        tval = child.findtext("tempo")
                        if tval and declared_bpm is None:
                            try:
                                # MuseScore tempo is quarter notes per second
                                b = float(tval) * 60.0
                                if 30 <= b <= 240:
                                    declared_bpm = int(round(b))
                            except ValueError:
                                pass
                    elif tag == "Dynamic":
                        sub = child.findtext("subtype")
                        if sub and re.match(r"^(ppp|pp|p|mp|mf|f|ff|fff|fp|sfz|sf)$", sub):
                            m_dict["dynamics"].append([tick, sub])
                    elif tag == "Tuplet":
                        norm = child.findtext("normalNotes")
                        act = child.findtext("actualNotes")
                        if norm and act and int(act) > 0:
                            tuplet_ratio = float(norm) / float(act)
                    elif tag == "endTuplet":
                        tuplet_ratio = 1.0
                    elif tag == "location":
                        frac = child.findtext("fractions")
                        if frac and "/" in frac:
                            a, b = frac.split("/")
                            tick = max(0, int(round(tick + DIVISIONS * 4 * float(a) / max(1.0, float(b)))))
                    elif tag == "Rest":
                        dt = child.findtext("durationType") or "quarter"
                        dots = int(child.findtext("dots") or 0)
                        if dt == "measure":
                            dur = int(round(DIVISIONS * 4 * cur_time[0] / max(1, cur_time[1])))
                        else:
                            dur = MS_DUR_MAP.get(dt, DIVISIONS)
                            if dots == 1: dur *= 1.5
                            elif dots == 2: dur *= 1.75
                            dur = max(2, int(round(dur * tuplet_ratio)))
                        m_dict["rests"].append([sid, min(4, vi), tick, dur])
                        tick += dur
                    elif tag == "Chord":
                        dt = child.findtext("durationType") or "quarter"
                        dots = int(child.findtext("dots") or 0)
                        is_grace = child.find("grace") is not None or any(g.tag.startswith("grace") or g.tag.startswith("acciaccatura") or g.tag.startswith("appoggiatura") for g in child)
                        dur = MS_DUR_MAP.get(dt, DIVISIONS)
                        if dots == 1: dur *= 1.5
                        elif dots == 2: dur *= 1.75
                        dur = max(2, int(round(dur * tuplet_ratio)))
                        chord_flags = 0
                        if is_grace: chord_flags |= FLAG_GRACE
                        if dots == 1: chord_flags |= FLAG_DOTTED
                        elif dots >= 2: chord_flags |= FLAG_DOUBLE_DOTTED
                        for art in child.findall("Articulation"):
                            st = art.findtext("subtype") or ""
                            if "staccato" in st: chord_flags |= FLAG_STACCATO
                            elif "accent" in st or "marcato" in st: chord_flags |= FLAG_ACCENT
                            elif "tenuto" in st: chord_flags |= FLAG_TENUTO
                            elif "fermata" in st: chord_flags |= FLAG_FERMATA

                        for note_el in child.findall("Note"):
                            p_txt = note_el.findtext("pitch")
                            if not p_txt:
                                continue
                            midi = int(p_txt)
                            if midi < 21 or midi > 108:
                                continue
                            tpc_txt = note_el.findtext("tpc")
                            if tpc_txt:
                                step_idx, alter = tpc_to_step_alter(int(tpc_txt))
                                oct_v = (midi - alter) // 12 - 1
                            else:
                                # fallback from midi
                                pc = midi % 12
                                step_map = [(0,0),(0,1),(1,0),(2,-1),(2,0),(3,0),(3,1),(4,0),(5,-1),(5,0),(6,-1),(6,0)]
                                step_idx, alter = step_map[pc]
                                oct_v = midi // 12 - 1
                            nflags = chord_flags
                            exp_acc = None
                            acc_el = note_el.find("Accidental/subtype")
                            if acc_el is not None and acc_el.text:
                                at = acc_el.text
                                if "Sharp2" in at: exp_acc = 2
                                elif "Flat2" in at: exp_acc = -2
                                elif "Sharp" in at: exp_acc = 1
                                elif "Flat" in at: exp_acc = -1
                                elif "Natural" in at: exp_acc = 0
                            # Ties
                            for sp in note_el.findall("Spanner"):
                                if sp.attrib.get("type") == "Tie":
                                    if sp.find("next") is not None:
                                        nflags |= FLAG_TIE_START
                                    if sp.find("prev") is not None:
                                        nflags |= FLAG_TIE_STOP
                            m_dict["notes"].append([sid, min(4, vi), tick, dur, midi, step_idx, oct_v, exp_acc, nflags])
                        if not is_grace:
                            tick += dur
        if changed_key: m_dict["key"] = cur_key
        if changed_time: m_dict["time"] = list(cur_time)
        if changed_clef: m_dict["clefs"] = [staff_clefs[1], staff_clefs[2]]
        if not m_dict["dynamics"]: del m_dict["dynamics"]
        if m_dict["notes"] or m_dict["rests"]:
            measures.append(m_dict)

    if len(measures) < 4:
        return None
    catalog = extract_catalog(f"{title} {path.stem}")
    return build_score_dict(
        composer=composer,
        era=era,
        title=title,
        catalog=catalog,
        work_group=default_work_group,
        movement_num=int(mov_num) if mov_num.isdigit() else None,
        movement_title=mov_title or None,
        work_title=work_title or None,
        key_fifths=measures[0].get("key", 0),
        mode="minor" if "min" in title.lower() else "major",
        time_sig=measures[0].get("time", [4, 4]),
        declared_bpm=declared_bpm,
        measures=measures,
        source=source_label,
        license_name="CC BY-NC-SA 4.0 (DCMLab)",
        file_stem=path.stem,
    )

# ---------------------------------------------------------------------------
# 3. MUSICXML (.musicxml / .mxl) PARSER
# ---------------------------------------------------------------------------
def strip_ns(tag: str) -> str:
    return tag.split("}", 1)[1] if "}" in tag else tag

def load_musicxml_root(path: pathlib.Path):
    if path.suffix.lower() == ".mxl":
        with zipfile.ZipFile(path) as z:
            target = None
            if "META-INF/container.xml" in z.namelist():
                c_root = ET.fromstring(z.read("META-INF/container.xml"))
                for rf in c_root.iter():
                    if strip_ns(rf.tag) == "rootfile" and rf.attrib.get("full-path"):
                        target = rf.attrib["full-path"]
                        break
            if not target or target not in z.namelist():
                xmls = [n for n in z.namelist() if n.lower().endswith((".xml", ".musicxml")) and "META-INF" not in n]
                target = xmls[0] if xmls else None
            if not target:
                return None
            info = z.getinfo(target)
            if info.file_size > 8_000_000:
                return None
            return ET.fromstring(z.read(target))
    if path.stat().st_size > 8_000_000:
        return None
    return ET.parse(path).getroot()

def is_solo_piano_musicxml(root: ET.Element, name_hint: str = "") -> bool:
    if REJECT_TITLE_WORDS.search(name_hint):
        return False
    part_list = None
    for ch in root:
        if strip_ns(ch.tag) == "part-list":
            part_list = ch
            break
    if part_list is None:
        return False
    score_parts = [c for c in part_list if strip_ns(c.tag) == "score-part"]
    if not score_parts or len(score_parts) > 2:
        return False

    piano_hits = 0
    for sp in score_parts:
        pname = ""
        iname = ""
        midi_prog = None
        for ch in sp:
            tg = strip_ns(ch.tag)
            if tg == "part-name":
                pname = ch.text or ""
            elif tg == "score-instrument":
                for sub in ch:
                    if strip_ns(sub.tag) == "instrument-name":
                        iname = sub.text or ""
            elif tg == "midi-instrument":
                for sub in ch:
                    if strip_ns(sub.tag) == "midi-program" and sub.text:
                        try: midi_prog = int(sub.text)
                        except ValueError: pass
        label = f"{pname} {iname}".strip()
        if NON_PIANO_WORDS.search(label):
            return False
        if PIANO_WORDS.search(label) or (midi_prog is not None and 1 <= midi_prog <= 8):
            piano_hits += 1

    if piano_hits == len(score_parts):
        return True
    # Also accept 1 part with <staves>2</staves> if not rejected by non-piano names
    staves_2 = False
    for el in root.iter():
        if strip_ns(el.tag) == "staves" and el.text and el.text.strip() == "2":
            staves_2 = True
            break
    if len(score_parts) == 1 and staves_2 and piano_hits >= 0:
        return True
    return False

def parse_musicxml_file(path: pathlib.Path, source_label: str, fallback_title: str = "", fallback_composer: str = "", check_piano: bool = False):
    try:
        root = load_musicxml_root(path)
    except Exception:
        return None
    if root is None or strip_ns(root.tag) != "score-partwise":
        return None

    work_title = ""
    mov_title = ""
    creator_comp = ""
    for ch in root:
        tg = strip_ns(ch.tag)
        if tg == "work":
            for sub in ch:
                if strip_ns(sub.tag) == "work-title" and sub.text:
                    work_title = sub.text.strip()
        elif tg == "movement-title" and ch.text:
            mov_title = ch.text.strip()
        elif tg == "identification":
            for sub in ch:
                if strip_ns(sub.tag) == "creator" and sub.attrib.get("type", "").lower() in ("composer", "") and sub.text:
                    if not creator_comp:
                        creator_comp = sub.text.strip()

    title = work_title or mov_title or fallback_title or path.stem
    if work_title and mov_title and mov_title.lower() not in work_title.lower():
        title = f"{work_title} — {mov_title}"
    title = re.sub(r"\s+", " ", title).strip()

    if check_piano and not is_solo_piano_musicxml(root, f"{title} {fallback_title}"):
        return None

    composer, era = normalize_composer(creator_comp or fallback_composer, f"{title} {fallback_title} {path}")
    if not composer:
        if check_piano:
            return None
        composer = fallback_composer
    if not composer:
        return None

    parts = [c for c in root if strip_ns(c.tag) == "part"]
    if not parts or len(parts) > 2:
        return None

    # Merge parts into unified measures
    measures_by_idx = {}
    cur_key = 0
    cur_mode = "major"
    cur_time = [4, 4]
    staff_clefs = {1: "G2", 2: "F4"}
    declared_bpm = None
    key_seen = False

    for p_idx, part in enumerate(parts):
        xml_div = 1
        default_staff = 1 if p_idx == 0 else 2
        part_measures = [c for c in part if strip_ns(c.tag) == "measure"]
        for mi, m_el in enumerate(part_measures):
            m_dict = measures_by_idx.setdefault(mi, {"n": mi + 1, "notes": [], "rests": [], "dynamics": [], "_ck": False, "_ct": False, "_cc": False})
            if mi == 0 and p_idx == 0:
                m_dict["_ck"] = m_dict["_ct"] = m_dict["_cc"] = True
            cursor = 0
            last_note_tick = 0
            for ch in m_el:
                tg = strip_ns(ch.tag)
                if tg == "attributes":
                    for sub in ch:
                        stg = strip_ns(sub.tag)
                        if stg == "divisions" and sub.text:
                            try: xml_div = max(1, int(float(sub.text)))
                            except ValueError: pass
                        elif stg == "key":
                            for ks in sub:
                                ktg = strip_ns(ks.tag)
                                if ktg == "fifths" and ks.text:
                                    cur_key = int(ks.text)
                                    m_dict["_ck"] = True
                                    key_seen = True
                                elif ktg == "mode" and ks.text:
                                    cur_mode = ks.text.strip()
                        elif stg == "time":
                            b = bt = None
                            for ts in sub:
                                ttg = strip_ns(ts.tag)
                                if ttg == "beats" and ts.text: b = ts.text.strip()
                                elif ttg == "beat-type" and ts.text: bt = ts.text.strip()
                            if b and bt and b.isdigit() and bt.isdigit():
                                cur_time = [int(b), int(bt)]
                                m_dict["_ct"] = True
                        elif stg == "clef":
                            snum = int(sub.attrib.get("number", str(default_staff)))
                            sign = ""
                            line = ""
                            for cs in sub:
                                if strip_ns(cs.tag) == "sign" and cs.text: sign = cs.text.strip()
                                elif strip_ns(cs.tag) == "line" and cs.text: line = cs.text.strip()
                            sid = 1 if snum == 1 else 2
                            if sign == "F":
                                staff_clefs[sid] = "F4"
                            elif sign == "G":
                                staff_clefs[sid] = "G2"
                            m_dict["_cc"] = True
                elif tg == "direction":
                    for sub in ch.iter():
                        stg = strip_ns(sub.tag)
                        if stg == "sound" and sub.attrib.get("tempo") and declared_bpm is None:
                            try:
                                b = float(sub.attrib["tempo"])
                                if 30 <= b <= 240:
                                    declared_bpm = int(round(b))
                            except ValueError:
                                pass
                        elif stg == "per-minute" and sub.text and declared_bpm is None:
                            m = re.search(r"(\d+(?:\.\d+)?)", sub.text)
                            if m:
                                b = float(m.group(1))
                                if 30 <= b <= 240:
                                    declared_bpm = int(round(b))
                        elif stg == "dynamics":
                            for dch in sub:
                                dn = strip_ns(dch.tag)
                                if re.match(r"^(ppp|pp|p|mp|mf|f|ff|fff|fp|sfz|sf)$", dn):
                                    m_dict["dynamics"].append([cursor, dn])
                elif tg == "backup":
                    dur_t = 0
                    for sub in ch:
                        if strip_ns(sub.tag) == "duration" and sub.text:
                            dur_t = int(round(float(sub.text) * DIVISIONS / xml_div))
                    cursor = max(0, cursor - dur_t)
                elif tg == "forward":
                    dur_t = 0
                    for sub in ch:
                        if strip_ns(sub.tag) == "duration" and sub.text:
                            dur_t = int(round(float(sub.text) * DIVISIONS / xml_div))
                    cursor += dur_t
                elif tg == "note":
                    is_chord = False
                    is_rest = False
                    is_grace = False
                    dur_t = 0
                    staff = default_staff
                    voice = 1
                    step_s = "C"
                    oct_v = 4
                    alter = 0
                    exp_acc = None
                    dots = 0
                    flags = 0
                    for sub in ch:
                        stg = strip_ns(sub.tag)
                        if stg == "chord": is_chord = True
                        elif stg == "rest": is_rest = True
                        elif stg == "grace": is_grace = True
                        elif stg == "dot": dots += 1
                        elif stg == "duration" and sub.text:
                            dur_t = int(round(float(sub.text) * DIVISIONS / xml_div))
                        elif stg == "staff" and sub.text:
                            staff = 1 if int(sub.text) == 1 else 2
                        elif stg == "voice" and sub.text:
                            try: voice = max(1, min(4, int(sub.text)))
                            except ValueError: voice = 1
                        elif stg == "pitch":
                            for ps in sub:
                                pst = strip_ns(ps.tag)
                                if pst == "step" and ps.text: step_s = ps.text.strip().upper()
                                elif pst == "octave" and ps.text: oct_v = int(ps.text)
                                elif pst == "alter" and ps.text: alter = int(round(float(ps.text)))
                        elif stg == "accidental" and sub.text:
                            at = sub.text.strip().lower()
                            if at == "sharp": exp_acc = 1
                            elif at == "flat": exp_acc = -1
                            elif at == "natural": exp_acc = 0
                            elif at in ("double-sharp", "sharp-sharp"): exp_acc = 2
                            elif at in ("flat-flat", "double-flat"): exp_acc = -2
                        elif stg == "tie":
                            tt = sub.attrib.get("type", "")
                            if tt == "start": flags |= FLAG_TIE_START
                            elif tt == "stop": flags |= FLAG_TIE_STOP
                        elif stg == "notations":
                            for ns in sub.iter():
                                nst = strip_ns(ns.tag)
                                if nst == "staccato": flags |= FLAG_STACCATO
                                elif nst == "accent": flags |= FLAG_ACCENT
                                elif nst == "tenuto": flags |= FLAG_TENUTO
                                elif nst == "fermata": flags |= FLAG_FERMATA

                    if is_grace:
                        flags |= FLAG_GRACE
                        dur_t = max(dur_t, 12)
                    if dots == 1: flags |= FLAG_DOTTED
                    elif dots >= 2: flags |= FLAG_DOUBLE_DOTTED

                    start_t = last_note_tick if is_chord else cursor
                    if not is_chord and not is_grace:
                        last_note_tick = cursor
                        cursor += max(0, dur_t)
                    if dur_t <= 0:
                        continue
                    if is_rest:
                        m_dict["rests"].append([staff, voice, start_t, dur_t])
                    else:
                        midi, step_idx, oct_clean = pitch_to_midi_step_oct_acc(step_s, oct_v, alter)
                        if 21 <= midi <= 108:
                            m_dict["notes"].append([staff, voice, start_t, dur_t, midi, step_idx, oct_clean, exp_acc, flags])

            if m_dict["_ck"]: m_dict["key"] = cur_key
            if m_dict["_ct"]: m_dict["time"] = list(cur_time)
            if m_dict["_cc"]: m_dict["clefs"] = [staff_clefs[1], staff_clefs[2]]

    measures = []
    for mi in sorted(measures_by_idx.keys()):
        md = measures_by_idx[mi]
        md.pop("_ck", None)
        md.pop("_ct", None)
        md.pop("_cc", None)
        if not md["dynamics"]:
            del md["dynamics"]
        if md["notes"] or md["rests"]:
            measures.append(md)

    if len(measures) < 4:
        return None

    # Check if 2 staves actually used; if all on staff 1, split gently at C4
    st_cnt = Counter(n[0] for m in measures for n in m["notes"])
    if st_cnt[2] == 0:
        for m in measures:
            for n in m["notes"]:
                n[0] = 1 if n[4] >= 60 else 2

    catalog = extract_catalog(f"{title} {fallback_title}")
    return build_score_dict(
        composer=composer,
        era=era,
        title=title,
        catalog=catalog,
        work_group="",
        key_fifths=measures[0].get("key", 0),
        mode=cur_mode,
        time_sig=measures[0].get("time", [4, 4]),
        declared_bpm=declared_bpm,
        measures=measures,
        source=source_label,
        license_name="CC0-1.0" if "PDMX" in source_label else "CC BY-NC-SA 4.0",
        file_stem=path.stem,
    )

# ---------------------------------------------------------------------------
# BUILDER & DEDUP
# ---------------------------------------------------------------------------
def build_score_dict(
    composer: str,
    era: str,
    title: str,
    catalog: str,
    work_group: str,
    key_fifths: int,
    mode: str,
    time_sig: list[int],
    declared_bpm: int | None,
    measures: list[dict],
    source: str,
    license_name: str,
    file_stem: str,
    movement_num: int | None = None,
    movement_title: str | None = None,
    work_title: str | None = None,
):
    note_count = sum(len(m["notes"]) for m in measures)
    if note_count < 16 or len(measures) < 4:
        return None
    # Count distinct onset events
    onset_keys = set()
    for mi, m in enumerate(measures):
        for n in m["notes"]:
            if not (n[8] & FLAG_GRACE):
                onset_keys.add((mi, n[2]))
    if len(onset_keys) < 8:
        return None

    diff, piano_years, bpm, duration_sec = compute_difficulty_and_tempo(measures, title, composer, catalog, declared_bpm)
    form = infer_form(title, f"{work_group} {file_stem}")
    kl = key_label_fr(key_fifths, mode)
    tl = f"{time_sig[0]}/{time_sig[1]}"

    # Clean title
    title = re.sub(r"\s+", " ", title).strip(" -–—")
    if len(title) < 2:
        return None

    # First 16 non-grace MIDI pitches for dedup fingerprint
    incipit = []
    for m in measures:
        for n in sorted(m["notes"], key=lambda x: (x[2], -x[4])):
            if not (n[8] & FLAG_GRACE):
                incipit.append(n[4])
                if len(incipit) >= 16:
                    break
        if len(incipit) >= 16:
            break
    inc_hash = hashlib.md5(bytes(incipit)).hexdigest()[:10]

    # Ensure unique deterministic ID
    sid = f"{slugify(composer.split()[-1])}-{slugify(catalog or title)}-{inc_hash[:6]}"
    score = {
        "id": sid,
        "title": title,
        "composer": composer,
        "catalogNum": catalog,
        "era": era,
        "form": form,
        "difficulty": diff,
        "pianoYears": piano_years,
        "tempoBpm": bpm,
        "divisions": DIVISIONS,
        "keyLabel": kl,
        "timeLabel": tl,
        "durationSec": duration_sec,
        "source": source,
        "license": license_name,
        "measures": measures,
    }
    if work_group:
        score["workGroup"] = work_group
    if work_title:
        score["workTitle"] = work_title
    if movement_num is not None:
        score["movementNum"] = movement_num
    if movement_title:
        score["movementTitle"] = movement_title
    return score, inc_hash, note_count

def _parse_pdmx_worker(args):
    fpath_str, fallback_title = args
    return parse_musicxml_file(
        pathlib.Path(fpath_str),
        "PDMX (Public Domain MusicXML)",
        fallback_title=fallback_title,
        fallback_composer="",
        check_piano=True,
    )

def main():
    src_root = pathlib.Path("/tmp/partitura_sources")
    out_dir = pathlib.Path(__file__).resolve().parent.parent / "data"
    out_dir.mkdir(parents=True, exist_ok=True)

    # Candidate list: (priority, parser_fn_tuple)
    # Lower priority number wins during deduplication!
    collected = []
    seen_ids = set()
    seen_inc = {}  # (composer_norm, inc_hash) -> idx in collected
    seen_cat_key = {}  # (composer_norm, cat_norm, m_bucket) -> idx in collected

    def register(result, priority: int, wg_override: str = "", wt_override: str = ""):
        if result is None:
            return False
        score, inc_hash, note_count = result
        if wg_override and not score.get("workGroup"):
            score["workGroup"] = wg_override
        if wt_override and not score.get("workTitle"):
            score["workTitle"] = wt_override

        comp_k = strip_accents(score["composer"]).lower()
        cat_norm = strip_accents(score.get("catalogNum", "")).lower().replace(" ", "").replace(".", "")
        m_len = len(score["measures"])
        t_key = strip_accents(score["title"]).lower()
        m_bucket = m_len // 12

        # Exact incipit + composer match + similar length => duplicate
        inc_key = (comp_k, inc_hash, m_len // 20)
        if inc_key in seen_inc:
            old_idx = seen_inc[inc_key]
            if priority < collected[old_idx][0]:
                collected[old_idx] = (priority, score, note_count)
                return True
            return False

        # For Chopin first editions & duplicate catalogs, also dedup by (composer, catalog, title-form-prefix)
        if cat_norm and len(cat_norm) >= 4:
            ck = (comp_k, cat_norm, re.sub(r"[^a-z]", "", t_key[:14]), m_bucket)
            if ck in seen_cat_key:
                old_idx = seen_cat_key[ck]
                if priority < collected[old_idx][0]:
                    collected[old_idx] = (priority, score, note_count)
                    return True
                return False
            seen_cat_key[ck] = len(collected)

        seen_inc[inc_key] = len(collected)
        collected.append((priority, score, note_count))
        return True

    def scan_kern_repo(repo_name: str, subpath: str, source_label: str, composer: str, era: str, priority: int, wg_prefix: str = "", filter_fn=None, limit=None):
        base = src_root / "kern" / repo_name / subpath
        if not base.exists():
            base = src_root / "kern" / repo_name
        if not base.exists():
            print(f"SKIP missing {repo_name}", flush=True)
            return
        files = sorted(base.rglob("*.krn"))
        if filter_fn:
            files = [f for f in files if filter_fn(f)]
        if limit:
            files = files[:limit]
        added = 0
        for f in files:
            res = parse_kern_file(f, source_label, default_composer=composer, default_era=era, default_work_group=wg_prefix)
            if res is not None:
                # Attach workGroup for sonata/suite movements
                sc = res[0]
                if wg_prefix == "AUTO_SONATA":
                    m = re.search(r"sonata(\d+)", f.stem.lower())
                    if m:
                        wg = f"{slugify(composer.split()[-1])}-sonata-{int(m.group(1)):02d}"
                        sc["workGroup"] = wg
                        sc["workTitle"] = f"Sonate pour piano n° {int(m.group(1))}"
                        mv = re.search(r"sonata\d+-(\d+)", f.stem.lower())
                        if mv:
                            sc["movementNum"] = int(mv.group(1))
                elif wg_prefix == "bach-wtc":
                    if "wtc1" in f.stem.lower():
                        sc["workGroup"] = "bach-wtc-1"
                        sc["workTitle"] = "Le Clavier bien tempéré, Livre I"
                    elif "wtc2" in f.stem.lower():
                        sc["workGroup"] = "bach-wtc-2"
                        sc["workTitle"] = "Le Clavier bien tempéré, Livre II"
                if register(res, priority):
                    added += 1
        print(f"  [kern] {repo_name:28s}: files={len(files):4d} kept={added:4d}", flush=True)

    print("=== 1. Humdrum **kern corpora ===", flush=True)
    scan_kern_repo("bach-wtc", "kern", "CCARH / Humdrum", "Johann Sebastian Bach", "Baroque", 1, "bach-wtc")
    scan_kern_repo("inventions", "kern", "CCARH / Humdrum", "Johann Sebastian Bach", "Baroque", 1, "bach-inventions")
    scan_kern_repo("art-of-the-fugue", "kern", "CCARH / Humdrum", "Johann Sebastian Bach", "Baroque", 1, "bach-art-of-fugue")
    scan_kern_repo("bach-musical-offering", "kern", "CCARH / Humdrum", "Johann Sebastian Bach", "Baroque", 1, "bach-musical-offering")
    scan_kern_repo("bach-370-chorales", "kern", "CCARH / Humdrum", "Johann Sebastian Bach", "Baroque", 2, "bach-370-chorales")
    scan_kern_repo("mozart-piano-sonatas", "kern", "Humdrum / Alte Mozart-Ausgabe", "Wolfgang Amadeus Mozart", "Classique", 1, "AUTO_SONATA")
    scan_kern_repo("beethoven-piano-sonatas", "kern", "Humdrum / Durand 1915", "Ludwig van Beethoven", "Classique", 1, "AUTO_SONATA")
    scan_kern_repo("haydn-piano-sonatas", "kern", "Humdrum / Universal 1901", "Joseph Haydn", "Classique", 1, "AUTO_SONATA")
    scan_kern_repo("scarlatti-keyboard-sonatas", "kern", "Humdrum / Scarlatti", "Domenico Scarlatti", "Baroque", 1, "scarlatti-sonatas")
    scan_kern_repo("joplin", "kern", "Humdrum / Scott Joplin", "Scott Joplin", "Ragtime", 1, "joplin-rags")
    scan_kern_repo("hummel-preludes", "kern", "Humdrum / Hummel", "Johann Nepomuk Hummel", "Classique", 1, "hummel-op67")
    scan_kern_repo("scriabin", "", "Humdrum / Scriabin", "Alexandre Scriabine", "Romantique", 1, "scriabin-piano")
    scan_kern_repo("chopin-mazurkas", "kern", "Humdrum / Chopin", "Frédéric Chopin", "Romantique", 1, "chopin-mazurkas")
    scan_kern_repo("chopin-preludes", "kern", "Humdrum / Chopin", "Frédéric Chopin", "Romantique", 1, "chopin-op28")

    # TAVERN: merge phrase slices (_01a_a, _02b_a, ...) into complete variations grouped by work!
    tav_root = src_root / "kern" / "TAVERN"
    if tav_root.exists():
        tav_works = sorted(tav_root.glob("*/*/Joined"))
        tav_added = 0
        for wd in tav_works:
            comp_raw = wd.parent.parent.name
            work_code = wd.parent.name
            comp_name, comp_era = normalize_composer(comp_raw)
            if not comp_name:
                continue
            by_var = defaultdict(list)
            for f in sorted(wd.glob("*_a.krn")):
                m = re.match(r"^([^_]+)_(\d+)_", f.name)
                if m:
                    by_var[int(m.group(2))].append(f)
            for var_num in sorted(by_var.keys()):
                pfiles = sorted(by_var[var_num])
                merged_measures = []
                title_base = ""
                key_f = 0
                mode_v = "major"
                bpm_v = None
                for pf in pfiles:
                    res = parse_kern_file(pf, "TAVERN Variations Corpus", default_composer=comp_name, default_era=comp_era)
                    if res is None:
                        continue
                    sc_p = res[0]
                    if not title_base:
                        title_base = sc_p["title"].split("—")[0].strip()
                        key_f = sc_p["measures"][0].get("key", 0)
                        bpm_v = sc_p.get("tempoBpm")
                        mode_v = "minor" if "mineur" in sc_p.get("keyLabel", "") else "major"
                    for meas in sc_p["measures"]:
                        meas["n"] = len(merged_measures) + 1
                        merged_measures.append(meas)
                if len(merged_measures) < 4:
                    continue
                v_label = "Thème" if var_num == 0 else f"Variation {var_num}"
                full_title = f"{title_base} — {v_label}" if title_base else f"Variations {work_code} — {v_label}"
                wg = f"tavern-{work_code.lower()}"
                res_m = build_score_dict(
                    composer=comp_name,
                    era=comp_era,
                    title=full_title,
                    catalog=work_code,
                    work_group=wg,
                    movement_num=var_num + 1,
                    movement_title=v_label,
                    work_title=title_base or f"Variations {work_code}",
                    key_fifths=key_f,
                    mode=mode_v,
                    time_sig=merged_measures[0].get("time", [4, 4]),
                    declared_bpm=bpm_v,
                    measures=merged_measures,
                    source="TAVERN Variations Corpus",
                    license_name="CC BY-NC-SA 4.0 (TAVERN)",
                    file_stem=f"{work_code}-v{var_num:02d}",
                )
                if register(res_m, 2, wg_override=wg, wt_override=title_base or f"Variations {work_code}"):
                    tav_added += 1
        print(f"  [kern] {'TAVERN (merged variations)':28s}: works={len(tav_works):3d} kept={tav_added:4d}", flush=True)

    # Chopin First Editions: keep ONE edition per unique opus/work prefix (preferring first file sorted by opus)
    chopin_dir = src_root / "kern" / "chopin-first-editions" / "kern"
    if chopin_dir.exists():
        # Group by numeric prefix like 001-1, 028-04, etc.
        by_work = {}
        for f in sorted(chopin_dir.glob("*.krn")):
            m = re.match(r"^(\d+-\d+)", f.name)
            key = m.group(1) if m else f.stem
            if key not in by_work:
                by_work[key] = f
        added = 0
        for f in by_work.values():
            res = parse_kern_file(f, "NIFC Chopin First Editions", default_composer="Frédéric Chopin", default_era="Romantique")
            if register(res, 2):
                added += 1
        print(f"  [kern] {'chopin-first-editions':28s}: unique={len(by_work):4d} kept={added:4d}", flush=True)

    # NIFC Polish Scores: strictly solo piano/fortepian/klavier with 2 **kern spines!
    ps_dir = src_root / "kern" / "polish-scores"
    if ps_dir.exists():
        ps_files = sorted(ps_dir.rglob("*.krn"))
        candidates = []
        for f in ps_files:
            fn = f.name.lower()
            if any(bad in fn for bad in ["orch", "concerto", "symph", "quartet", "quintet", "trio", "piesni", "song", "choral", "msza", "mass", "vesper", "aria", "duet", "skrzyp", "violin", "cello", "flute", "flet", "klarnet", "organ", "organy"]):
                continue
            if any(good in fn for good in ["piano", "fortepian", "klavier", "mazur", "polonez", "polonais", "walc", "waltz", "valse", "nokturn", "nocturn", "prelud", "etiud", "etud", "sonat", "rondo", "scherz", "ballad", "fantaz", "impromptu", "krakowiak", "kujawiak", "dumka", "elegi", "marsz", "march", "menuet", "gavott", "tarantell"]):
                candidates.append(f)
        added = 0
        for f in candidates:
            # Quick header check: must have exactly 2 **kern spines
            try:
                head = f.read_text(encoding="utf-8", errors="replace")[:4000]
            except Exception:
                continue
            spine_line = next((l for l in head.splitlines() if l.startswith("**")), "")
            if spine_line.split("\t").count("**kern") != 2:
                continue
            if any(tok in spine_line for tok in ("**text", "**silbe")):
                continue
            res = parse_kern_file(f, "NIFC Polish Scores", default_era="Romantique")
            if register(res, 4):
                added += 1
        print(f"  [kern] {'polish-scores (solo piano)':28s}: cand={len(candidates):4d} kept={added:4d}", flush=True)

    print("=== 2. DCMLab MuseScore 3 (.mscx) corpora ===", flush=True)
    dcml_configs = [
        ("bach_en_fr_suites", "Johann Sebastian Bach", "Baroque", 1, "bach-suites"),
        ("beethoven_piano_sonatas", "Ludwig van Beethoven", "Classique", 1, "beethoven-sonatas"),
        ("mozart_piano_sonatas", "Wolfgang Amadeus Mozart", "Classique", 1, "mozart-sonatas"),
        ("scarlatti_sonatas", "Domenico Scarlatti", "Baroque", 1, "scarlatti-sonatas"),
        ("debussy_childrens_corner", "Claude Debussy", "Impressionniste", 1, "debussy-childrens-corner"),
        ("debussy_deux_arabesques", "Claude Debussy", "Impressionniste", 1, "debussy-arabesques"),
        ("debussy_estampes", "Claude Debussy", "Impressionniste", 1, "debussy-estampes"),
        ("debussy_etudes", "Claude Debussy", "Impressionniste", 1, "debussy-etudes"),
        ("debussy_images", "Claude Debussy", "Impressionniste", 1, "debussy-images"),
        ("debussy_other_piano_pieces", "Claude Debussy", "Impressionniste", 1, "debussy-other"),
        ("debussy_pour_le_piano", "Claude Debussy", "Impressionniste", 1, "debussy-pour-le-piano"),
        ("debussy_preludes", "Claude Debussy", "Impressionniste", 1, "debussy-preludes"),
        ("debussy_suite_bergamasque", "Claude Debussy", "Impressionniste", 1, "debussy-suite-bergamasque"),
        ("grieg_lyric_pieces", "Edvard Grieg", "Romantique", 1, "grieg-lyric-pieces"),
        ("handel_keyboard", "Georg Friedrich Haendel", "Baroque", 1, "handel-keyboard"),
        ("couperin_clavecin", "François Couperin", "Baroque", 1, "couperin-clavecin"),
        ("tchaikovsky_seasons", "Piotr Ilitch Tchaïkovski", "Romantique", 1, "tchaikovsky-seasons"),
        ("schumann_kinderszenen", "Robert Schumann", "Romantique", 1, "schumann-kinderszenen"),
        ("liszt_pelerinage", "Franz Liszt", "Romantique", 1, "liszt-pelerinage"),
        ("rachmaninoff_piano", "Sergueï Rachmaninov", "Romantique", 1, "rachmaninoff-piano"),
        ("ravel_piano", "Maurice Ravel", "Impressionniste", 1, "ravel-piano"),
        ("bartok_bagatelles", "Béla Bartók", "Moderne", 1, "bartok-op6"),
        ("medtner_tales", "Nikolaï Medtner", "Romantique", 1, "medtner-tales"),
        ("dvorak_silhouettes", "Antonín Dvořák", "Romantique", 1, "dvorak-op8"),
        ("chopin_mazurkas", "Frédéric Chopin", "Romantique", 1, "chopin-mazurkas"),
        ("cpe_bach_keyboard", "Carl Philipp Emanuel Bach", "Classique", 1, "cpe-bach-keyboard"),
        ("jc_bach_sonatas", "Johann Christian Bach", "Classique", 1, "jc-bach-sonatas"),
        ("wf_bach_sonatas", "Wilhelm Friedemann Bach", "Baroque", 1, "wf-bach-sonatas"),
        ("kozeluh_sonatas", "Leopold Koželuch", "Classique", 1, "kozeluh-sonatas"),
        ("sweelinck_keyboard", "Jan Pieterszoon Sweelinck", "Renaissance", 1, "sweelinck-keyboard"),
        ("frescobaldi_fiori_musicali", "Girolamo Frescobaldi", "Baroque", 1, "frescobaldi-fiori"),
        ("poulenc_mouvements_perpetuels", "Francis Poulenc", "Moderne", 1, "poulenc-mouvements"),
    ]
    for repo_name, comp, era, prio, wg in dcml_configs:
        rdir = src_root / "dcml" / repo_name
        if not rdir.exists():
            continue
        # Prefer reviewed/ if it exists, else MS3/, else all .mscx
        rev = rdir / "reviewed"
        ms3 = rdir / "MS3"
        if rev.exists() and list(rev.glob("*.mscx")):
            files = sorted(rev.glob("*.mscx"))
        elif ms3.exists() and list(ms3.glob("*.mscx")):
            files = sorted(ms3.glob("*.mscx"))
        else:
            files = sorted(rdir.rglob("*.mscx"))
        added = 0
        for f in files:
            # Group Bach English/French suites properly
            eff_wg = wg
            if repo_name == "bach_en_fr_suites":
                m = re.search(r"(BWV\d+)", f.stem, re.I)
                if m:
                    eff_wg = m.group(1).lower()
            res = parse_mscx_file(f, "DCMLab", default_composer=comp, default_era=era, default_work_group=eff_wg)
            if register(res, prio, wg_override=eff_wg):
                added += 1
        print(f"  [mscx] {repo_name:30s}: files={len(files):3d} kept={added:3d}", flush=True)

    print("=== 3. ASAP MusicXML corpus ===", flush=True)
    asap_dir = src_root / "xml" / "asap-dataset"
    if asap_dir.exists():
        afiles = sorted(asap_dir.rglob("*.musicxml"))
        added = 0
        for f in afiles:
            rel = str(f.relative_to(asap_dir))
            parts = rel.split("/")
            comp_hint = parts[0] if parts else ""
            title_hint = parts[1].replace("_", " ") if len(parts) > 1 else f.stem
            res = parse_musicxml_file(f, "ASAP Dataset", fallback_title=title_hint, fallback_composer=comp_hint, check_piano=False)
            if register(res, 2):
                added += 1
        print(f"  [xml]  asap-dataset                  : files={len(afiles):3d} kept={added:3d}", flush=True)

    print("=== 4. PDMX Classical Solo Piano MXL ===", flush=True)
    pdmx_dir = src_root / "pdmx"
    meta_file = pdmx_dir / "_meta.json"
    if meta_file.exists():
        import concurrent.futures
        items = json.loads(meta_file.read_text())
        tasks = [
            (str(pdmx_dir / pathlib.Path(it["path"]).name), it.get("name", ""))
            for it in items
            if (pdmx_dir / pathlib.Path(it["path"]).name).exists()
        ]
        added = 0
        rejected = 0
        with concurrent.futures.ProcessPoolExecutor(max_workers=4) as ex:
            for i, res in enumerate(ex.map(_parse_pdmx_worker, tasks, chunksize=24), 1):
                if res is not None:
                    if register(res, 3):
                        added += 1
                else:
                    rejected += 1
                if i % 400 == 0 or i == len(tasks):
                    print(f"    pdmx progress {i}/{len(tasks)} kept={added} rej={rejected}", flush=True)
        print(f"  [mxl]  pdmx                          : total={len(tasks):4d} kept={added:4d} rejected={rejected:4d}", flush=True)

    # Deduplicate exact IDs if any collision remained
    final_scores = []
    used_ids = set()
    for _, sc, nc in collected:
        base_id = sc["id"]
        uid = base_id
        k = 2
        while uid in used_ids:
            uid = f"{base_id}-{k}"
            k += 1
        used_ids.add(uid)
        sc["id"] = uid
        final_scores.append((sc, nc))

    # Sort nicely by composer then catalog/title
    final_scores.sort(key=lambda x: (x[0]["composer"], x[0].get("workGroup", ""), x[0].get("movementNum") or 999, x[0]["title"]))

    # Build workGroups map
    work_groups = {}
    for sc, _ in final_scores:
        wg = sc.get("workGroup")
        if not wg:
            continue
        if wg not in work_groups:
            work_groups[wg] = {
                "id": wg,
                "title": sc.get("workTitle") or sc["title"].split("—")[0].strip(),
                "composer": sc["composer"],
                "catalogNum": sc.get("catalogNum", ""),
                "era": sc["era"],
                "movementIds": [],
            }
        work_groups[wg]["movementIds"].append(sc["id"])
    # Remove singleton work groups (only multi-movement works need group selector)
    work_groups = {k: v for k, v in work_groups.items() if len(v["movementIds"]) >= 2}
    for sc, _ in final_scores:
        if sc.get("workGroup") and sc["workGroup"] not in work_groups:
            sc.pop("workGroup", None)
            sc.pop("workTitle", None)

    # Write scores.pack + scores.idx.json
    pack_path = out_dir / "scores.pack"
    idx_map = {}
    catalog_entries = []
    composer_counts = Counter()
    composer_eras = {}
    era_counts = Counter()
    form_counts = Counter()
    year_counts = Counter()

    with open(pack_path, "wb") as pf:
        offset = 0
        for sc, nc in final_scores:
            raw = json.dumps(sc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            gz = gzip.compress(raw, compresslevel=6, mtime=0)
            pf.write(gz)
            idx_map[sc["id"]] = [offset, len(gz)]
            offset += len(gz)

            composer_counts[sc["composer"]] += 1
            composer_eras[sc["composer"]] = sc["era"]
            era_counts[sc["era"]] += 1
            form_counts[sc["form"]] += 1
            year_counts[sc["pianoYears"]] += 1

            entry = {
                "id": sc["id"],
                "title": sc["title"],
                "composer": sc["composer"],
                "catalogNum": sc.get("catalogNum", ""),
                "era": sc["era"],
                "form": sc["form"],
                "difficulty": sc["difficulty"],
                "pianoYears": sc["pianoYears"],
                "keyLabel": sc["keyLabel"],
                "timeLabel": sc["timeLabel"],
                "tempoBpm": sc["tempoBpm"],
                "measures": len(sc["measures"]),
                "noteCount": nc,
                "durationSec": sc["durationSec"],
                "source": sc["source"],
            }
            if sc.get("workGroup"):
                entry["workGroup"] = sc["workGroup"]
                entry["workTitle"] = sc.get("workTitle", "")
            if sc.get("movementNum") is not None:
                entry["movementNum"] = sc["movementNum"]
            if sc.get("movementTitle"):
                entry["movementTitle"] = sc["movementTitle"]
            catalog_entries.append(entry)

    (out_dir / "scores.idx.json").write_text(json.dumps(idx_map, separators=(",", ":")))

    years_order = ["1re année", "2e année", "3e année", "4e année", "5–6 ans", "7–8 ans", "9+ ans"]
    catalog_doc = {
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "total": len(catalog_entries),
        "composers": [
            {"name": name, "count": cnt, "era": composer_eras.get(name, "Classique")}
            for name, cnt in composer_counts.most_common()
        ],
        "eras": [{"name": k, "count": v} for k, v in era_counts.most_common()],
        "forms": [{"name": k, "count": v} for k, v in form_counts.most_common()],
        "years": [{"name": y, "count": year_counts.get(y, 0)} for y in years_order],
        "workGroups": work_groups,
        "scores": catalog_entries,
    }
    cat_raw = json.dumps(catalog_doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    (out_dir / "catalog.json.gz").write_bytes(gzip.compress(cat_raw, compresslevel=6, mtime=0))

    print("\n=== COMPILATION SUMMARY ===", flush=True)
    print(f"Total unique piano scores : {len(catalog_entries)}", flush=True)
    print(f"Unique composers          : {len(composer_counts)}", flush=True)
    print(f"Multi-movement work groups: {len(work_groups)}", flush=True)
    print(f"scores.pack size          : {pack_path.stat().st_size / 1e6:.2f} MB", flush=True)
    print(f"catalog.json.gz size      : {(out_dir / 'catalog.json.gz').stat().st_size / 1e6:.2f} MB", flush=True)
    print("Top 20 composers:", composer_counts.most_common(20), flush=True)
    print("Piano years:", [(y, year_counts.get(y, 0)) for y in years_order], flush=True)
    print("Eras:", era_counts.most_common(), flush=True)

if __name__ == "__main__":
    main()
