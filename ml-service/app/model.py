"""Loads the pre-trained ONNX model and scores one transaction.

Model: MuhFawad1/fraud-scoring-model, "fraud-v1" (MIT licence), trained by its
author on synthetic card data only. It is used here in shadow mode.
"""
import hashlib
import math
from pathlib import Path

import numpy as np
import onnxruntime as ort

MODEL_NAME = "fraud-v1-pretrained"
# Order matters: it is the order the model was trained with.
FEATURES = [
    "amount_log", "txn_count_1h", "amount_sum_1h", "txn_count_24h", "amount_ratio_24h",
    "foreign", "night", "risky_mcc", "seconds_since_last",
]
# What each feature looks like when there is nothing unusual about it.
CALM = {
    "txn_count_1h": 0, "amount_sum_1h": 0, "txn_count_24h": 1, "amount_ratio_24h": 1,
    "foreign": 0, "night": 0, "risky_mcc": 0, "seconds_since_last": 86400,
}


class FraudModel:
    def __init__(self, path: Path):
        data = path.read_bytes()
        self.checksum = hashlib.sha256(data).hexdigest()
        self.session = ort.InferenceSession(data, providers=["CPUExecutionProvider"])
        meta = self.session.get_modelmeta().custom_metadata_map
        if meta.get("features") != ",".join(FEATURES):
            raise RuntimeError("The model file expects different features than this service sends")
        self.version = meta["version"]
        self.review_threshold = float(meta["review_threshold"])
        self.decline_threshold = float(meta["decline_threshold"])

    def info(self) -> dict:
        return {
            "modelName": MODEL_NAME,
            "modelVersion": self.version,
            "featureSchemaVersion": "v1",
            "artifactChecksum": self.checksum,
            "features": FEATURES,
            "reviewThreshold": self.review_threshold,
            "declineThreshold": self.decline_threshold,
            "trainingData": "Synthetic card transactions (by the model's author)",
            "licence": "MIT",
        }

    def score(self, values: dict) -> dict:
        row = [math.log1p(values["amount"])] + [float(values[name]) for name in FEATURES[1:]]
        # One extra row per feature with only that feature made ordinary; the drop
        # in score shows how much the feature pushed this transaction up.
        changed = [i for i, name in enumerate(FEATURES) if name in CALM and row[i] != CALM[name]]
        rows = [row] + [row[:i] + [CALM[FEATURES[i]]] + row[i + 1:] for i in changed]
        probabilities = self.session.run(None, {"features": np.array(rows, dtype=np.float32)})[1][:, 1]
        probability = min(max(float(probabilities[0]), 0.0), 1.0)
        reasons = sorted(
            ({"feature": FEATURES[i], "value": round(row[i], 4), "impact": round(probability - float(p), 4)}
             for i, p in zip(changed, probabilities[1:])),
            key=lambda r: r["impact"], reverse=True,
        )
        return {
            "fraudProbability": probability,
            "explanation": {"topReasons": [r for r in reasons if r["impact"] >= 0.01][:3]},
        }
