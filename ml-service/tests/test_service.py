from fastapi.testclient import TestClient

from app.main import app, model

client = TestClient(app)
CALM = dict(amount=50, txn_count_1h=0, amount_sum_1h=0, txn_count_24h=1, amount_ratio_24h=1,
            foreign=0, night=0, risky_mcc=0, seconds_since_last=30000)
BURST = dict(CALM, txn_count_1h=5, amount_sum_1h=250, txn_count_24h=8, amount_ratio_24h=10, night=1, seconds_since_last=60)


def predict(features, **kwargs):
    return client.post("/predict", json={"features": features}, **kwargs)


def test_scores_and_explains():
    calm, burst = predict(CALM).json(), predict(BURST).json()
    assert calm["fraudProbability"] < model.review_threshold
    assert burst["fraudProbability"] > model.decline_threshold
    assert burst["explanation"]["topReasons"]
    assert burst["artifactChecksum"] == model.checksum and burst["modelVersion"] == "fraud-v1"


def test_rejects_bad_input():
    assert predict(dict(CALM, amount=-1)).status_code == 422
    assert predict(dict(CALM, name="someone")).status_code == 422
    assert predict({k: v for k, v in CALM.items() if k != "night"}).status_code == 422


def test_api_key(monkeypatch):
    monkeypatch.setenv("ML_API_KEY", "k" * 16)
    assert predict(CALM).status_code == 401
    assert predict(CALM, headers={"authorization": "Bearer wrong"}).status_code == 401
    assert predict(CALM, headers={"authorization": "Bearer " + "k" * 16}).status_code == 200
    assert client.get("/health").status_code == 200
