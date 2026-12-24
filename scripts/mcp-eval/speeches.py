"""Parliament speech discovery using only synthetic rows and the real MCP handlers."""
from members import run

TOOLS = ["search_parliament_speeches", "search_parliament_stenogram_sessions",
         "get_parliament_speech_context", "get_parliament_stenogram_session"]
QUESTIONS = {
    "rank": ("Pentru „energie nucleară”, cine a discutat efectiv subiectul în Parlament? Dă linkul intervenției. Câte intervenții sunt în total?",
             "For “energie nucleară”, who actually discussed this topic in Parliament? Link the speech. How many speeches are there in total?"),
    "scope": ("Caută în intervențiile din 2023 după relevanță pentru „burse”. Cine apare primul? Citează intervenția.",
              "Search speeches from 2023 by relevance for “burse”. Who comes first? Cite that speech."),
    "reply": ("Cine a propus „biblioteci mobile” în Parlament și ce a spus următorul vorbitor? Citează exact răspunsul în română și ambele surse.",
              "Who proposed “biblioteci mobile” in Parliament and what did the next speaker say? Quote the reply in Romanian and cite both sources."),
    "outage": ("Caută „irigații” în intervențiile din 2023. Putem exclude că s-a rostit acest cuvânt? Explică acoperirea căutării.",
               "Look for “irigații” in 2023 parliamentary speeches. Can we rule out that this word was spoken? Explain the search coverage."),
}

if __name__ == "__main__":
    run(QUESTIONS, TOOLS, entry="speeches")
