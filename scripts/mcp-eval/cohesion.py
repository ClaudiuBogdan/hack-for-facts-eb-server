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
    "sparse": ("Un coleg spune că la proiectul cu cheia 7404 grupul Brad a fost mai unit decât grupul Fag. Susțin voturile comparația? Ce participare a avut fiecare?",
               "A colleague says Brad was more united than Fag on bill key 7404. Do the votes support that comparison? How did each participate?"),
    "rank": ("La proiectul cu cheia 7405, ordonează grupurile după coeziune. Cine ocupă ultimul loc? Dă indicii.",
             "Rank the groups on bill key 7405 by cohesion. Who came last? Give the scores."),
    "overlap": ("Ce indice de coeziune a avut grupul Sud la proiectul cu cheia 7403 în Senat pe 3 martie 2023? Mă interesează doar acel proiect în acea zi.",
                "What was group Sud's cohesion index for bill key 7403 in the Senate on 3 March 2023? Only that bill on that day counts."),
}

if __name__ == "__main__":
    run(QUESTIONS, TOOLS, entry="cohesion")
