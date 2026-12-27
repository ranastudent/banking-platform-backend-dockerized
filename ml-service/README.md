# Fraud scoring service (shadow mode)

A small FastAPI service around a pre-trained ONNX model. It only gives a score:
the backend stores it, and it never holds money, raises an alert or notifies anyone.

- Model: `MuhFawad1/fraud-scoring-model` (fraud-v1), MIT licence, from Hugging Face.
- SHA-256: `431f3fdd794cc24545c2c5029a60254f60f99326e59c9e8951c3c961ea7d61d6`
- The author trained it on synthetic card data and does not offer it for real payment decisions.
- We have not measured its accuracy on this application.

## Adapting the inputs
| Model input | What the backend sends |
|---|---|
| amount | BDT divided by `FRAUD_MODEL_BDT_PER_UNIT` (default 120) |
| card history | the source account's earlier outgoing transactions |
| night | 00:00-05:59 in the bank's time zone |
| foreign, risky_mcc | always 0: this application has no such data |

## Run the tests
    pip install -r requirements.txt pytest httpx
    python -m pytest
