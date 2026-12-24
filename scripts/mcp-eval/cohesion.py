"""Bilingual voting cohesion trial, with synthetic bills and groups."""
from members import run

TOOLS = ["rank_parliament_vote_cohesion"]
QUESTIONS = {
    "tie": ("Ce grupuri au cea mai mare coeziune la proiectul cu cheia 7401? Cât a votat pentru fiecare dintre ele? Citează sursa.",
            "Which groups have the highest voting cohesion on bill key 7401? What share voted in favour in each of those groups? Cite the source."),
    "zero": ("Compară coeziunea grupurilor Pin și Tei la proiectul cu cheia 7402. Care a fost mai divizat? Explică valorile.",
             "Compare the cohesion of groups Pin and Tei on bill key 7402. Which was more divided? Explain the values."),
    "pool": ("În Senat, între 1 și 2 martie 2023 inclusiv, ce indice de coeziune a avut grupul Nord? Dovedește că a fost divizat la fiecare vot?",
             "In the Senate from 1 to 2 March 2023 inclusive, what was the cohesion index for group Nord? Does it prove the group split on each vote?"),
    "mixed": ("Pentru proiectul cu cheia 7403, ce coeziune a avut grupul Sud numai în Senat? Contează doar voturile din Senat.",
              "For bill key 7403, what was group Sud's cohesion in the Senate alone? Only Senate votes count."),
}

if __name__ == "__main__":
    run(QUESTIONS, TOOLS, entry="cohesion")
