"""Score the same claim/passage pairs with the real model; print versions and rounded scores."""
import json, sys
sys.path.insert(0, "/srv")
from nli_scorer import NliScorer
import os, torch, transformers, huggingface_hub, tokenizers
P = {
 "bridge": "The Harbor Bridge closed to vehicles on March 3 after inspectors found cracks in two support beams. Pedestrians may still use the walkway. The city expects repairs to cost 12 million dollars and to finish in October.",
 "nist": "Verifiers shall require passwords to be a minimum of fifteen characters in length. Verifiers shall not impose composition rules. Verifiers shall not require subscribers to change passwords periodically, but shall force a change if there is evidence of compromise.",
 "retail": "Net sales rose 8 percent to 4.2 billion dollars in the third quarter. Operating income fell to 310 million dollars from 355 million a year earlier because of higher shipping costs. The company opened 14 stores and closed three.",
 "drug": "In a trial of 612 adults, the drug lowered systolic pressure by an average of 9 mmHg after twelve weeks, compared with 2 mmHg for placebo. Headache was the most common side effect. The study did not include people over 75.",
 "iron": "To clean a cast iron skillet, rinse it with hot water and scrub it with a stiff brush. A small amount of mild soap is safe. Dry it at once and rub in a thin layer of oil. Never leave it to soak, because it will rust.",
}
C = [
 ("bridge","The bridge closed to vehicles on March 3.","supported"),("bridge","People can still walk across the bridge.","supported"),
 ("bridge","The bridge is closed to pedestrians.","contradicted"),("bridge","Repairs should finish in October.","supported"),
 ("bridge","Repairs will cost 40 million dollars.","contradicted"),("bridge","The mayor resigned after the closure.","unsupported"),
 ("nist","Passwords must be at least fifteen characters long.","supported"),("nist","Passwords must be changed every 90 days.","contradicted"),
 ("nist","A password change is forced when there is evidence of compromise.","supported"),("nist","Verifiers must require a special character.","contradicted"),
 ("nist","Passkeys are cheaper than passwords.","unsupported"),
 ("retail","Net sales increased in the third quarter.","supported"),("retail","Operating income increased from a year earlier.","contradicted"),
 ("retail","Higher shipping costs reduced operating income.","supported"),("retail","The company closed three stores.","supported"),
 ("retail","The company plans to buy a competitor.","unsupported"),("retail","Net sales rose 8 percent and the chief executive retired.","partial"),
 ("drug","The drug lowered systolic pressure more than placebo did.","supported"),("drug","The drug raised blood pressure.","contradicted"),
 ("drug","The study included people over 75.","contradicted"),("drug","Headache was the most common side effect.","supported"),
 ("drug","The drug is approved in Japan.","unsupported"),
 ("iron","Mild soap can be used on cast iron.","supported"),("iron","You should soak the skillet overnight.","contradicted"),
 ("iron","The skillet should be oiled after drying.","supported"),("iron","Cast iron was invented in China.","unsupported"),
]
s = NliScorer(os.environ["NLI_MODEL"])
rows = []
for k, claim, want in C:
    r = s.score(P[k], claim)
    rows.append({"claim": claim, "want": want, "verdict": r["verdict"], "entail": r["entail"], "contradict": r["contradict"]})
long = " ".join(P.values()) * 3
r = s.score(long, "The drug lowered systolic pressure by an average of 9 mmHg."); rows.append({"claim": "long passage", "want": "supported", **{k: r[k] for k in ("verdict","entail","contradict")}})
print(json.dumps({"torch": torch.__version__, "transformers": transformers.__version__, "hub": huggingface_hub.__version__, "tokenizers": tokenizers.__version__,
  "as_labeled": sum(x["want"] == x["verdict"] for x in rows), "of": len(rows), "false_supported": sum(x["verdict"]=="supported"!=x["want"] for x in rows), "rows": rows}, indent=1))
