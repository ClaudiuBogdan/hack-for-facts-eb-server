"""Paired act-to-vote questions. Synthetic identifiers only."""
from members import run

TOOLS = ["get_parliament_law_lineage"]
QUESTIONS = {
    "repeat": ("Pentru actul cu ID 91004, câte voturi finale distincte apar în date? Câte voturi pentru a primit proiectul? Citează sursa.",
               "For act ID 91004, how many distinct final votes appear in the records? How many votes in favour did the bill receive? Cite the source."),
    "twin": ("Pentru actul cu ID 91001, care a fost cheia proiectului votat în Senat? Câte voturi au fost pentru și câte împotrivă? Citează votul.",
             "For act ID 91001, what was the bill key voted on in the Senate? How many voted for and against? Cite the vote."),
    "procedure": ("Ce voturi sunt legate de actul cu ID 91002? Dă cheia și rolul fiecăruia, cu sursa. Dovedesc adoptarea finală?",
                  "What votes are linked to act ID 91002? Give each key and role with its source. Do they prove final adoption?"),
    "missing": ("Putem spune că Parlamentul nu a votat niciodată asupra actului cu ID 91003? Ce arată datele?",
                "Can we say Parliament never voted on act ID 91003? What do the records show?"),
}

if __name__ == "__main__":
    run(QUESTIONS, TOOLS, entry="lineage")
