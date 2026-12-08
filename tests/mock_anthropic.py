from fastapi.responses import JSONResponse
"""Fake Anthropic Messages API for local testing (returns canned transcriptions of the sample book)."""
import json, itertools
from fastapi import FastAPI, Request
app = FastAPI()
fx = lambda v, c=.95, **k: {"status": "read", "value": v, "confidence": c, **k}
E = {"status": "empty"}
B = {k: E for k in ["FO2_GAS_CTR","FO2_GAS_CONS","FO3_GAS_CTR","FO3_GAS_CONS","FO1_HFO_CTR","FO1_HFO_CONS","FO2_HFO_CTR","FO2_HFO_CONS","FO3_HFO_CTR","FO3_HFO_CONS","HFO_TOTAL"]}
PAGES = [
 {"page_type":"page_a","production_date":"2026-10-05","date_confidence":.9,"fields":{"F1_021003_CTR":fx("5006242.7"),"F1_021003_CONS":fx("5771.6"),"PWR_27A_CTR":fx("19631.36",.6,alternatives=["19637.36"]),"PWR_27A_CONS":fx("23.75"),"PWR_27B_CTR":fx("3724.12"),"PWR_27B_CONS":fx("3.15")}},
 {"page_type":"page_b","production_date":None,"fields":{**B,"FO1_GAS_CTR":fx("9196767.636",.85),"FO1_GAS_CONS":fx("13177.155"),"GAS_TOTAL":fx("13177.155")}},
 {"page_type":"page_a","production_date":"2026-10-07","date_confidence":.95,"fields":{"F1_021003_CTR":fx("5017160.2"),"F1_021003_CONS":fx("5801.2"),"PWR_27A_CTR":fx("19679.58"),"PWR_27A_CONS":fx("23.45"),"PWR_27B_CTR":fx("3730.47",.6,alternatives=["3730.43"]),"PWR_27B_CONS":fx("3.1")}},
 {"page_type":"page_b","production_date":"2026-10-07","date_confidence":.9,"fields":{**B,"FO1_GAS_CTR":fx("9221939.865"),"FO1_GAS_CONS":E,"GAS_TOTAL":fx("12635.9")}},
 {"page_type":"page_a","production_date":"2026-10-08","date_confidence":.95,"fields":{"F1_021003_CTR":fx("5021372.8"),"F1_021003_CONS":fx("4212.6"),"PWR_27A_CTR":fx("19703.69"),"PWR_27A_CONS":fx("24.11"),"PWR_27B_CTR":fx("3733.80"),"PWR_27B_CONS":fx("3.37")}},
 {"page_type":"page_b","production_date":"2026-10-08","date_confidence":.95,"fields":{**B,"FO1_GAS_CTR":fx("9234919.408",.55,alternatives=["9234419.404"]),"FO1_GAS_CONS":fx("12479.539"),"GAS_TOTAL":fx("12479.539")}},
 {"page_type":"page_a","blank_form":True,"fields":{}}, {"page_type":"page_b","blank_form":True,"fields":{}}]
# a shift-wise gas counter sheet (3 days). 2-Nov 22:00 gas F01 is misread (9585454 instead of 9535454),
# 3-Nov 06:00 furnace F03 is empty. Furnace and gas F02/F03 do not move, like the real sheet.
_K = lambda f1: [f1, "1192725.173", "703257.9094", "460024.06", "1278778.6", "869293.46"]
GAS = {"sheet": "gas_counter", "notes": "", "days": [
  {"sno": 1, "date_text": "1-Nov", "day": 1, "month": 11, "year": None, "y0": .14, "y1": .2,
   "r14": _K("9519302.944"), "r22": _K("9523209.866"), "r06": _K("9527459.400"), "doubt": []},
  {"sno": 2, "date_text": "2-Nov", "day": 2, "month": 11, "year": None, "y0": .24, "y1": .3,
   "r14": _K("9531453.150"), "r22": _K("9585454.298"), "r06": _K("9539610.200"),
   "doubt": [{"row": "22:00", "col": 1, "confidence": .6, "alternatives": ["9535454.298"], "note": "3rd digit 3 or 8"}]},
  {"sno": 3, "date_text": "3-Nov", "day": 3, "month": 11, "year": None, "y0": .34, "y1": .4,
   "r14": _K("9543642.696"), "r22": _K("9547640.185"), "r06": _K("9551727.263")[:5] + [""], "doubt": []}]}
it = itertools.cycle(PAGES); calls = []
@app.post("/v1/messages")
async def messages(req: Request):
    body = await req.json(); calls.append({"key": req.headers.get("x-api-key"), "images": sum(1 for c in body["messages"][0]["content"] if c["type"] == "image"), "model": body["model"]})
    # error modes chosen by the (fake) key, mirroring the real API's error bodies
    k = req.headers.get("x-api-key")
    if k == "fake-no-credit":
        return JSONResponse({"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}, 400)
    if k == "fake-revoked":
        return JSONResponse({"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}, 401)
    text = body["messages"][0]["content"][-1]["text"]
    out = GAS if "SHIFT-WISE GAS COUNTER" in text else {"value":"39001.777","drum_digits":"039001","dials":[{"multiplier":.1,"digit":7,"position":7.7}],"confidence":.8} if "flow totaliser" in text else next(it)
    return {"content":[{"type":"text","text":"```json\n"+json.dumps(out)+"\n```"}],"stop_reason":"end_turn"}
@app.get("/calls")
def get_calls(): return calls
