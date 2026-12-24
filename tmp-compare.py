"""Pairs whose text has characters that compatibility normalization changes, scored with the real model."""
import json, os, sys
sys.path.insert(0, "/srv")
from nli_scorer import NliScorer
import transformers
P = {
 "recipe": "Preheat the oven to 180 ℃. Mix ½ cup of sugar with 1¼ cups of flour… then add two eggs. Bake for 25\u00a0minutes and let the cake cool before slicing.",
 "firm": "Acme™ said its of\ufb01ce in Zürich will close in June… The \ufb01rm plans to keep all 340 employees, who will work from home. Pro\ufb01t rose 6\u202f% in the \ufb01rst quarter.",
 "wide": "The Ｘ２００ camera weighs ４５０ grams and records video in ４Ｋ. It does not support wireless charging. The battery lasts nine hours.",
 "area": "The park covers 12 km² and lies 800 m above sea level. Camping isn’t allowed… Dogs must be kept on a lead. Entry is free on Sundays.",
 "law": "Section Ⅳ of the act limits rent increases to 3½ percent a year. Landlords must give 60\u00a0days’ notice № 12 in writing. Hotels are exempt.",
}
C = [
 ("recipe","The recipe uses half a cup of sugar.","supported"),("recipe","The oven should be at 180 degrees Celsius.","supported"),("recipe","The cake contains no eggs.","contradicted"),("recipe","Bake the cake for 25 minutes.","supported"),("recipe","The recipe won an award.","unsupported"),
 ("firm","Acme's office in Zurich will close in June.","supported"),("firm","The firm will lay off all its employees.","contradicted"),("firm","Profit rose in the first quarter.","supported"),("firm","Pro\ufb01t fell in the \ufb01rst quarter.","contradicted"),("firm","Acme is buying a rival.","unsupported"),
 ("wide","The X200 camera weighs 450 grams.","supported"),("wide","The camera records 4K video.","supported"),("wide","The camera supports wireless charging.","contradicted"),("wide","The Ｘ２００ is waterproof.","unsupported"),
 ("area","The park covers 12 square kilometres.","supported"),("area","Camping is allowed in the park.","contradicted"),("area","Dogs must be on a lead.","supported"),("area","The park opened in 1931.","unsupported"),
 ("law","Rent increases are limited to 3.5 percent a year.","supported"),("law","Landlords must give 60 days' notice in writing.","supported"),("law","Hotels are covered by the limit.","contradicted"),("law","The act was repealed.","unsupported"),
]
s = NliScorer(os.environ["NLI_MODEL"])
rows = []
for k, claim, want in C:
    r = s.score(P[k], claim)
    rows.append({"claim": claim, "want": want, "verdict": r["verdict"], "entail": r["entail"], "contradict": r["contradict"]})
print(json.dumps({"transformers": transformers.__version__, "tokens": s.tok.tokenize("Ｘ２００ ½ … ™ \ufb01rm"), "as_labeled": sum(x["want"] == x["verdict"] for x in rows), "of": len(rows),
  "false_supported": sum(x["verdict"] == "supported" != x["want"] for x in rows), "rows": rows}, indent=1))
