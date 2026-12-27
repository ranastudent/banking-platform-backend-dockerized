import os
import secrets
from pathlib import Path

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from .model import FraudModel

model = FraudModel(Path(os.getenv("MODEL_PATH", Path(__file__).parent.parent / "model" / "fraud-v1.onnx")))
app = FastAPI(title="Fraud scoring (shadow)", docs_url=None, redoc_url=None, openapi_url=None)


def require_key(authorization: str | None = Header(default=None)) -> None:
    key = os.getenv("ML_API_KEY", "")
    if key and not secrets.compare_digest((authorization or "").encode(), f"Bearer {key}".encode()):
        raise HTTPException(status_code=401, detail="Invalid API key")


class Features(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    amount: float = Field(gt=0, le=1e12)
    txn_count_1h: int = Field(ge=0)
    amount_sum_1h: float = Field(ge=0)
    txn_count_24h: int = Field(ge=0)
    amount_ratio_24h: float = Field(ge=0)
    foreign: int = Field(ge=0, le=1)
    night: int = Field(ge=0, le=1)
    risky_mcc: int = Field(ge=0, le=1)
    seconds_since_last: float = Field(ge=0, le=86400)


class PredictRequest(BaseModel):
    features: Features


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


@app.get("/model-info", dependencies=[Depends(require_key)])
def model_info() -> dict:
    return model.info()


@app.post("/predict", dependencies=[Depends(require_key)])
def predict(body: PredictRequest) -> dict:
    return {**model.info(), **model.score(body.features.model_dump())}
