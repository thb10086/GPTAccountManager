# -*- mode: python ; coding: utf-8 -*-
from pathlib import Path

from PyInstaller.utils.hooks import collect_all, collect_submodules

service_dir = Path(SPEC).resolve().parent
curl_datas, curl_binaries, curl_hidden = collect_all("curl_cffi")
psycopg_datas, psycopg_binaries, psycopg_hidden = collect_all("psycopg")
certifi_datas, certifi_binaries, certifi_hidden = collect_all("certifi")

a = Analysis(
    [str(service_dir / "app.py")],
    pathex=[str(service_dir)],
    binaries=[*curl_binaries, *psycopg_binaries, *certifi_binaries],
    datas=[*curl_datas, *psycopg_datas, *certifi_datas],
    hiddenimports=[
        *curl_hidden,
        *certifi_hidden,
        *collect_submodules("uvicorn"),
        "pydantic_settings",
        "dotenv",
        "src.email_otp.microsoft_client",
        *psycopg_hidden,
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "httpx"],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="gpt-login-service",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    name="gpt-login-service",
)
