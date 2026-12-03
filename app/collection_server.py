"""XR方言留声机公网采集服务，仅暴露小程序接口，不开放管理后台页面。"""
from fastapi import FastAPI

from . import collection, collection_imports, db

app = FastAPI(title="XR方言留声机采集服务", docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(collection.router)
app.include_router(collection_imports.router)
app.include_router(collection_imports.release_router)
app.include_router(collection_imports.batch_router)


@app.on_event("startup")
def startup() -> None:
    db.init_db()
    collection.init_schema()
    collection_imports.init_schema()


@app.get("/health")
def health():
    return {"ok": True, "service": "xr-dialect-collection", "time": db.now()}
