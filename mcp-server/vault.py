"""Open Muse Blind Vault supporting native macOS Keychain (free) and Proton Pass CLI (paid)."""

from __future__ import annotations

import asyncio
import base64
import csv
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import hmac
import io
import json
import logging
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import time
from typing import Any
from urllib.parse import parse_qs, urlparse
import uuid
import zipfile

from dotenv import dotenv_values, load_dotenv

logger = logging.getLogger("open_muse.vault")

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_OPEN_MUSE_DIR = Path.home() / ".open-muse"
_USER_ENV_FILE = _OPEN_MUSE_DIR / ".env"
_REPO_ENV_FILE = _PROJECT_ROOT / ".env"
_CONFIG_FILE = _OPEN_MUSE_DIR / "config.json"

if _USER_ENV_FILE.exists():
    load_dotenv(_USER_ENV_FILE, override=False)
if _REPO_ENV_FILE.exists():
    load_dotenv(_REPO_ENV_FILE, override=False)

_PLACEHOLDER_TOKEN_PREFIX = "pst_replace_with_"
_KEYCHAIN_SERVICE = "com.openmuse.vault"
_SECURITY_BIN = "/usr/bin/security"


class VaultError(RuntimeError):
    """Secret-safe error raised for vault failures."""


class CredentialNotFoundError(VaultError):
    """Raised when no matching login or TOTP item exists for the target domain."""


class _SessionExpiredError(VaultError):
    """Internal sentinel indicating the pass-cli session needs re-authentication."""


class SecretText:
    """Mutable secret byte container that can be explicitly zeroed after DOM injection."""

    __slots__ = ("_buf",)

    def __init__(self, value: str = "") -> None:
        self._buf = bytearray(value.encode("utf-8")) if value else bytearray()

    @property
    def is_empty(self) -> bool:
        return len(self._buf) == 0

    def as_str(self) -> str:
        if not self._buf:
            return ""
        return self._buf.decode("utf-8")

    def wipe(self) -> None:
        for idx in range(len(self._buf)):
            self._buf[idx] = 0
        self._buf.clear()

    def __repr__(self) -> str:
        return "<SecretText [REDACTED]>"

    def __str__(self) -> str:
        return "<SecretText [REDACTED]>"


@dataclass
class LoginCredentials:
    """Matched login record whose fields must be wiped immediately after form injection."""

    item_title: str
    username: SecretText
    email: SecretText
    password: SecretText
    share_id: str | None = None
    item_id: str | None = None

    def preferred_identifier(self, *, prefer_email: bool = False) -> SecretText:
        if prefer_email and not self.email.is_empty:
            return self.email
        if not self.username.is_empty:
            return self.username
        return self.email

    def wipe(self) -> None:
        self.username.wipe()
        self.email.wipe()
        self.password.wipe()


def normalize_host(value: str) -> str:
    """Normalize a URL or bare hostname into a lowercase host without leading www."""
    raw = (value or "").strip()
    if not raw:
        return ""
    candidate = raw if "://" in raw or raw.startswith("//") else f"https://{raw}"
    parsed = urlparse(candidate)
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if host.startswith("www.") and host.count(".") >= 2:
        host = host[4:]
    return host


def host_matches(target: str, candidate: str) -> bool:
    """Return True if target and candidate refer to the same site or legitimate subdomain."""
    t = normalize_host(target)
    c = normalize_host(candidate)
    if not t or not c:
        return False
    if t == c:
        return True
    short, long = (t, c) if len(t) < len(c) else (c, t)
    if "." not in short:
        return False
    return long.endswith(f".{short}")


def sanitize_reason(reason: str) -> str:
    """Normalize the audit reason string and cap it to pass-cli's 300-character limit."""
    cleaned = re.sub(r"\s+", " ", (reason or "").strip())
    if not cleaned:
        raise VaultError("A non-empty human-readable reason is required for vault audit logs.")
    return cleaned[:300]


def mask_username(value: str) -> str:
    """Return a non-sensitive masked display hint for a username or email."""
    raw = (value or "").strip()
    if not raw:
        return ""
    if "@" in raw:
        local, domain = raw.split("@", 1)
        prefix = local[:2] if len(local) > 2 else local[:1]
        return f"{prefix}***@{domain}"
    prefix = raw[:2] if len(raw) > 2 else raw[:1]
    return f"{prefix}***"


def generate_totp_code(secret_or_uri: str, *, for_time: int | float | None = None) -> str:
    """Compute an RFC 6238 TOTP code from a Base32 secret or otpauth://totp/ URI."""
    raw = (secret_or_uri or "").strip()
    if not raw:
        raise CredentialNotFoundError("No TOTP secret configured for this login item.")

    digits = 6
    period = 30
    algorithm = "SHA1"
    secret = raw

    if raw.lower().startswith("otpauth://"):
        parsed = urlparse(raw)
        qs = parse_qs(parsed.query)
        secret = (qs.get("secret") or [""])[0]
        try:
            digits = max(4, min(10, int((qs.get("digits") or ["6"])[0])))
        except ValueError:
            digits = 6
        try:
            period = max(1, int((qs.get("period") or ["30"])[0]))
        except ValueError:
            period = 30
        algorithm = ((qs.get("algorithm") or ["SHA1"])[0] or "SHA1").upper()

    cleaned_secret = re.sub(r"[\s\-]+", "", secret).upper()
    if not cleaned_secret:
        raise CredentialNotFoundError("TOTP URI is missing a valid secret.")
    pad_len = (-len(cleaned_secret)) % 8
    cleaned_secret_padded = cleaned_secret + ("=" * pad_len)
    try:
        key = base64.b32decode(cleaned_secret_padded, casefold=True)
    except Exception as exc:
        raise VaultError("Invalid Base32 TOTP secret.") from exc

    hash_fn = {
        "SHA1": hashlib.sha1,
        "SHA256": hashlib.sha256,
        "SHA512": hashlib.sha512,
    }.get(algorithm, hashlib.sha1)

    now = time.time() if for_time is None else float(for_time)
    counter = int(now // period)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hash_fn).digest()
    offset = digest[-1] & 0x0F
    binary = (
        ((digest[offset] & 0x7F) << 24)
        | ((digest[offset + 1] & 0xFF) << 16)
        | ((digest[offset + 2] & 0xFF) << 8)
        | (digest[offset + 3] & 0xFF)
    )
    otp = binary % (10**digits)
    return str(otp).zfill(digits)


def _extract_items(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        for key in ("items", "vaults", "data", "entries", "results"):
            nested = payload.get(key)
            if isinstance(nested, list):
                return [item for item in nested if isinstance(item, dict)]
    return []


def _collect_item_urls(item: dict[str, Any]) -> list[str]:
    urls: list[str] = []

    def _walk(node: Any, depth: int = 0) -> None:
        if depth > 5:
            return
        if isinstance(node, dict):
            for key, value in node.items():
                if key.lower() in ("urls", "url", "website", "websites", "domain"):
                    if isinstance(value, str) and value.strip():
                        urls.append(value.strip())
                    elif isinstance(value, list):
                        for entry in value:
                            if isinstance(entry, str) and entry.strip():
                                urls.append(entry.strip())
                elif isinstance(value, (dict, list)):
                    _walk(value, depth + 1)
        elif isinstance(node, list):
            for entry in node:
                if isinstance(entry, dict):
                    _walk(entry, depth + 1)

    _walk(item)
    return urls


def _extract_item_title(item: dict[str, Any]) -> str:
    for candidate in (
        item.get("title"),
        (item.get("content") or {}).get("title") if isinstance(item.get("content"), dict) else None,
        (item.get("metadata") or {}).get("name") if isinstance(item.get("metadata"), dict) else None,
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return ""


def _is_trashed(item: dict[str, Any]) -> bool:
    if item.get("trashed") is True:
        return True
    state = str(item.get("state") or "").strip().lower()
    return state in ("trashed", "deleted", "2")


def score_item_for_domain(item: dict[str, Any], target_domain: str) -> int:
    """Rank how strongly a vault item matches the requested domain."""
    if _is_trashed(item):
        return 0
    target_host = normalize_host(target_domain)
    if not target_host:
        return 0

    best = 0
    for url in _collect_item_urls(item):
        url_host = normalize_host(url)
        if not url_host:
            continue
        if url_host == target_host:
            best = max(best, 100)
        elif host_matches(target_host, url_host):
            best = max(best, 80)

    if best > 0:
        return best

    title = _extract_item_title(item)
    if not title:
        return 0
    title_lower = title.lower()
    if normalize_host(title) == target_host:
        return 70
    if re.search(rf"(?<![a-z0-9-]){re.escape(target_host)}(?![a-z0-9-])", title_lower):
        return 60

    primary_label = target_host.split(".")[0]
    if len(primary_label) >= 3:
        if title_lower == primary_label:
            return 50
        if re.search(rf"(?<![a-z0-9]){re.escape(primary_label)}(?![a-z0-9])", title_lower):
            return 40

    return 0


def _extract_login_fields(payload: Any) -> tuple[str, str, str]:
    """Extract (username, email, password) defensively across JSON layouts."""
    username = ""
    email = ""
    password = ""

    def _inspect(node: Any, depth: int = 0) -> None:
        nonlocal username, email, password
        if depth > 6:
            return
        if isinstance(node, dict):
            if not username and isinstance(node.get("username"), str) and node["username"]:
                username = node["username"]
            if not email and isinstance(node.get("email"), str) and node["email"]:
                email = node["email"]
            if not password and isinstance(node.get("password"), str) and node["password"]:
                password = node["password"]
            for key in ("item", "content", "Login", "login", "data", "extra_fields", "fields"):
                child = node.get(key)
                if isinstance(child, (dict, list)):
                    _inspect(child, depth + 1)
            for key, child in node.items():
                if key not in ("item", "content", "Login", "login", "data", "extra_fields", "fields"):
                    if isinstance(child, (dict, list)):
                        _inspect(child, depth + 1)
        elif isinstance(node, list):
            for entry in node:
                if isinstance(entry, dict):
                    _inspect(entry, depth + 1)

    _inspect(payload)
    return username, email, password


def _extract_totp_code(raw_output: str) -> str:
    """Extract a TOTP token from JSON or plain text output."""
    text = (raw_output or "").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"\b(\d{6,8})\b", text)
        return match.group(1) if match else ""

    candidates: list[str] = []

    def _walk(node: Any, depth: int = 0) -> None:
        if depth > 5:
            return
        if isinstance(node, str):
            if node.strip():
                candidates.append(node.strip())
        elif isinstance(node, dict):
            for key in ("code", "totp", "token", "otp", "value"):
                val = node.get(key)
                if isinstance(val, str) and val.strip():
                    candidates.append(val.strip())
                elif isinstance(val, (dict, list)):
                    _walk(val, depth + 1)
            for val in node.values():
                if isinstance(val, (dict, list)):
                    _walk(val, depth + 1)
        elif isinstance(node, list):
            for entry in node:
                _walk(entry, depth + 1)

    _walk(parsed)
    for item in candidates:
        if re.fullmatch(r"\d{6,8}", item):
            return item
    return candidates[0] if candidates else ""


class KeychainVault:
    """Native macOS Keychain blind credential store with masked non-secret index & audit log."""

    def __init__(
        self,
        *,
        service: str = _KEYCHAIN_SERVICE,
        index_file: Path | str | None = None,
        audit_file: Path | str | None = None,
        security_bin: str = _SECURITY_BIN,
    ) -> None:
        self.service = service.strip() or _KEYCHAIN_SERVICE
        self.index_file = (
            Path(index_file).expanduser()
            if index_file
            else (_OPEN_MUSE_DIR / "keychain-index.json")
        )
        self.audit_file = (
            Path(audit_file).expanduser()
            if audit_file
            else (_OPEN_MUSE_DIR / "vault-audit.jsonl")
        )
        self.security_bin = security_bin
        self._lock = asyncio.Lock()

    def _is_available(self) -> bool:
        return sys.platform == "darwin" and os.path.isfile(self.security_bin) and os.access(self.security_bin, os.X_OK)

    def _read_index_sync(self) -> list[dict[str, Any]]:
        try:
            if not self.index_file.exists():
                return []
            data = json.loads(self.index_file.read_text(encoding="utf-8"))
            items = data.get("items") if isinstance(data, dict) else data
            return [item for item in (items or []) if isinstance(item, dict)]
        except Exception:
            return []

    def _write_index_sync(self, items: list[dict[str, Any]]) -> None:
        self.index_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.index_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"items": items}, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        tmp.replace(self.index_file)
        try:
            os.chmod(self.index_file, 0o600)
        except OSError:
            pass

    def _append_audit_sync(self, *, action: str, domain: str, item_title: str, reason: str) -> None:
        try:
            self.audit_file.parent.mkdir(parents=True, exist_ok=True)
            entry = {
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "action": action,
                "backend": "keychain",
                "domain": normalize_host(domain),
                "itemTitle": item_title,
                "reason": reason,
            }
            with self.audit_file.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\n")
            os.chmod(self.audit_file, 0o600)
        except OSError:
            pass

    async def _run_security(
        self,
        args: list[str],
        *,
        stdin_text: str | None = None,
        timeout: float = 15.0,
    ) -> tuple[int, str, str]:
        if not self._is_available():
            raise VaultError("macOS Keychain (/usr/bin/security) is not available on this platform.")
        proc = await asyncio.create_subprocess_exec(
            self.security_bin,
            *args,
            stdin=asyncio.subprocess.PIPE if stdin_text is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdin_bytes = stdin_text.encode("utf-8") if stdin_text is not None else None
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                proc.communicate(input=stdin_bytes),
                timeout=timeout,
            )
        except asyncio.TimeoutError as exc:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            raise VaultError("macOS Keychain command timed out.") from exc
        return (
            proc.returncode or 0,
            stdout_bytes.decode("utf-8", errors="replace"),
            stderr_bytes.decode("utf-8", errors="replace"),
        )

    async def _write_secret_to_keychain(self, item_id: str, label: str, secret_payload: dict[str, str]) -> None:
        raw_json = json.dumps(secret_payload).encode("utf-8")
        b64_bytes = base64.b64encode(raw_json)
        hex_str = b64_bytes.hex()
        safe_label = re.sub(r'["\\\r\n]+', "", label).strip()[:120] or item_id
        batch_cmd = f'add-generic-password -U -s {self.service} -a {item_id} -l "{safe_label}" -X {hex_str}\n'

        rc, _out, _err = await self._run_security(["-i"], stdin_text=batch_cmd)
        # Clear local references immediately
        batch_cmd = ""
        hex_str = ""
        b64_bytes = b""
        raw_json = b""
        if rc != 0:
            raise VaultError("Failed to store login secret in macOS Keychain.")

    async def _read_secret_from_keychain(self, item_id: str) -> dict[str, str]:
        rc, stdout, _err = await self._run_security(
            ["find-generic-password", "-s", self.service, "-a", item_id, "-w"]
        )
        if rc != 0:
            raise CredentialNotFoundError("Keychain entry was not found or could not be unlocked.")

        raw = stdout.strip()
        stdout = ""
        decoded_bytes = b""
        try:
            # security -w prints ASCII Base64 directly; fall back to hex decode if needed
            try:
                decoded_bytes = base64.b64decode(raw.encode("ascii"), validate=True)
            except Exception:
                if len(raw) % 2 == 0 and re.fullmatch(r"[0-9a-fA-F]+", raw):
                    b64_candidate = bytes.fromhex(raw)
                    decoded_bytes = base64.b64decode(b64_candidate, validate=True)
                else:
                    raise
            parsed = json.loads(decoded_bytes.decode("utf-8"))
            if not isinstance(parsed, dict):
                raise VaultError("Malformed Keychain payload.")
            return {
                "username": str(parsed.get("username") or ""),
                "email": str(parsed.get("email") or ""),
                "password": str(parsed.get("password") or ""),
                "totp": str(parsed.get("totp") or ""),
            }
        except VaultError:
            raise
        except Exception as exc:
            raise VaultError("Unable to decode stored macOS Keychain secret.") from exc
        finally:
            raw = ""
            decoded_bytes = b""

    async def _delete_secret_from_keychain(self, item_id: str) -> None:
        await self._run_security(["delete-generic-password", "-s", self.service, "-a", item_id])

    async def add_or_update_item(
        self,
        *,
        title: str = "",
        domain: str = "",
        urls: list[str] | None = None,
        username: str = "",
        email: str = "",
        password: str = "",
        totp: str = "",
    ) -> tuple[dict[str, Any], bool]:
        """Store or update an encrypted login item in macOS Keychain and return non-secret metadata."""
        clean_urls = [u.strip() for u in (urls or []) if isinstance(u, str) and u.strip()]
        primary_domain = normalize_host(domain or (clean_urls[0] if clean_urls else "") or title)
        if not primary_domain:
            raise VaultError("A valid website domain or URL is required.")
        if not clean_urls:
            clean_urls = [f"https://{primary_domain}"]

        clean_user = username.strip()
        clean_email = email.strip()
        if not clean_email and "@" in clean_user:
            clean_email = clean_user
        identifier = clean_user or clean_email
        if not identifier and not password:
            raise VaultError("Username/email or password is required.")

        clean_title = (title or "").strip() or primary_domain
        clean_totp = (totp or "").strip()
        if clean_totp:
            # Validate TOTP secret/URI eagerly so invalid seeds fail loudly on save
            generate_totp_code(clean_totp)

        async with self._lock:
            items = self._read_index_sync()
            ident_key = identifier.lower()
            existing_idx = None
            for idx, entry in enumerate(items):
                entry_domain = normalize_host(str(entry.get("domain") or ""))
                entry_hint = str(entry.get("usernameHint") or "")
                entry_ident_hash = str(entry.get("identHash") or "")
                cur_hash = hashlib.sha256(f"{primary_domain}|{ident_key}".encode("utf-8")).hexdigest()[:16]
                if entry_ident_hash and entry_ident_hash == cur_hash:
                    existing_idx = idx
                    break
                if not entry_ident_hash and entry_domain == primary_domain and entry_hint == mask_username(identifier):
                    existing_idx = idx
                    break

            created = existing_idx is None
            item_id = (
                str(items[existing_idx]["id"])
                if existing_idx is not None and items[existing_idx].get("id")
                else uuid.uuid4().hex[:16]
            )
            ident_hash = hashlib.sha256(f"{primary_domain}|{ident_key}".encode("utf-8")).hexdigest()[:16]

            await self._write_secret_to_keychain(
                item_id,
                f"Open Muse ({primary_domain})",
                {
                    "username": clean_user,
                    "email": clean_email,
                    "password": password,
                    "totp": clean_totp,
                },
            )

            metadata: dict[str, Any] = {
                "id": item_id,
                "title": clean_title,
                "domain": primary_domain,
                "urls": clean_urls[:10],
                "usernameHint": mask_username(identifier),
                "identHash": ident_hash,
                "hasTotp": bool(clean_totp),
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            }
            if existing_idx is not None:
                items[existing_idx] = metadata
            else:
                items.append(metadata)
            self._write_index_sync(items)

        safe_meta = {k: v for k, v in metadata.items() if k != "identHash"}
        return safe_meta, created

    async def list_items(self) -> list[dict[str, Any]]:
        """Return non-secret metadata for all Keychain-stored login items."""
        async with self._lock:
            items = self._read_index_sync()
        return [{k: v for k, v in item.items() if k != "identHash"} for item in items]

    async def delete_item(self, item_id: str) -> bool:
        clean_id = (item_id or "").strip()
        if not clean_id:
            return False
        async with self._lock:
            items = self._read_index_sync()
            remaining = [entry for entry in items if str(entry.get("id") or "") != clean_id]
            if len(remaining) == len(items):
                return False
            await self._delete_secret_from_keychain(clean_id)
            self._write_index_sync(remaining)
            return True

    def _find_best_index_item(self, domain: str) -> dict[str, Any]:
        target_host = normalize_host(domain)
        if not target_host:
            raise VaultError("A valid domain is required to search macOS Keychain.")
        items = self._read_index_sync()
        best_item: dict[str, Any] | None = None
        best_score = 0
        for item in items:
            score = score_item_for_domain(item, target_host)
            if score > best_score:
                best_score = score
                best_item = item
        if not best_item or best_score == 0:
            raise CredentialNotFoundError(
                f"No login item matching '{target_host}' found in macOS Keychain Blind Vault. Add it in Settings."
            )
        return best_item

    async def get_login_credentials(self, domain: str, reason: str) -> LoginCredentials:
        clean_reason = sanitize_reason(reason)
        async with self._lock:
            matched = self._find_best_index_item(domain)
            item_id = str(matched.get("id") or "")
            item_title = _extract_item_title(matched) or normalize_host(domain)
            secret_data = await self._read_secret_from_keychain(item_id)
            self._append_audit_sync(
                action="get_login_credentials",
                domain=domain,
                item_title=item_title,
                reason=clean_reason,
            )

        creds = LoginCredentials(
            item_title=item_title,
            username=SecretText(secret_data.get("username", "")),
            email=SecretText(secret_data.get("email", "")),
            password=SecretText(secret_data.get("password", "")),
            item_id=item_id,
        )
        secret_data.clear()
        if creds.password.is_empty and creds.username.is_empty and creds.email.is_empty:
            creds.wipe()
            raise CredentialNotFoundError(f"Keychain item '{item_title}' has no login credentials.")
        return creds

    async def get_totp_code(self, domain: str, reason: str) -> SecretText:
        clean_reason = sanitize_reason(reason)
        async with self._lock:
            matched = self._find_best_index_item(domain)
            item_id = str(matched.get("id") or "")
            item_title = _extract_item_title(matched) or normalize_host(domain)
            secret_data = await self._read_secret_from_keychain(item_id)
            self._append_audit_sync(
                action="get_totp_code",
                domain=domain,
                item_title=item_title,
                reason=clean_reason,
            )

        totp_seed = secret_data.get("totp", "")
        secret_data.clear()
        code = generate_totp_code(totp_seed)
        totp_seed = ""
        return SecretText(code)

    async def check_status(self) -> dict[str, Any]:
        available = self._is_available()
        items = await self.list_items() if available else []
        count = len(items)
        return {
            "backend": "keychain",
            "installed": available,
            "cliVersion": "macOS Keychain",
            "tokenConfigured": True,
            "authMode": "keychain",
            "connected": available,
            "vaultName": "macOS Keychain",
            "vaults": ["macOS Keychain"],
            "itemCount": count,
            "message": (
                f"Keychain ({count} login{'s' if count != 1 else ''})"
                if count > 0
                else "Keychain (add logins)"
            )
            if available
            else "macOS Keychain unavailable",
        }


def _split_urls_field(raw_urls: Any) -> list[str]:
    if isinstance(raw_urls, list):
        return [str(u).strip() for u in raw_urls if str(u).strip()]
    if isinstance(raw_urls, str):
        return [part.strip() for part in re.split(r"[\s,;]+", raw_urls) if part.strip()]
    return []


def _parse_proton_pass_json_records(data: Any, vault_filter: str = "") -> tuple[list[dict[str, Any]], list[str]]:
    records: list[dict[str, Any]] = []
    vaults_found: list[str] = []
    filter_lower = vault_filter.strip().lower()

    raw_items_with_vault: list[tuple[str, dict[str, Any]]] = []
    if isinstance(data, dict) and isinstance(data.get("vaults"), dict):
        for vault_obj in data["vaults"].values():
            if not isinstance(vault_obj, dict):
                continue
            v_name = str(vault_obj.get("name") or "").strip()
            if v_name:
                vaults_found.append(v_name)
            for item in vault_obj.get("items") or []:
                if isinstance(item, dict):
                    raw_items_with_vault.append((v_name, item))
    else:
        for item in _extract_items(data):
            raw_items_with_vault.append(("", item))

    for v_name, item in raw_items_with_vault:
        if _is_trashed(item):
            continue
        if filter_lower and v_name and v_name.lower() != filter_lower:
            continue

        item_data = item.get("data") if isinstance(item.get("data"), dict) else item
        item_type = str(item_data.get("type") or item.get("type") or "").strip().lower()
        if item_type and item_type != "login":
            continue

        metadata = item_data.get("metadata") if isinstance(item_data.get("metadata"), dict) else {}
        content = item_data.get("content") if isinstance(item_data.get("content"), dict) else item_data

        title = str(metadata.get("name") or item_data.get("title") or item.get("title") or "").strip()
        email = str(content.get("itemEmail") or content.get("email") or "").strip()
        username = str(content.get("itemUsername") or content.get("username") or "").strip()
        password = str(content.get("password") or "").strip()
        totp = str(content.get("totpUri") or content.get("totp") or "").strip()
        urls = _split_urls_field(content.get("urls") or content.get("url") or [])

        if not (username or email or password):
            continue
        records.append(
            {
                "title": title,
                "urls": urls,
                "username": username,
                "email": email,
                "password": password,
                "totp": totp,
            }
        )

    return records, vaults_found


def _parse_proton_pass_csv_records(text: str, vault_filter: str = "") -> tuple[list[dict[str, Any]], list[str]]:
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
    records: list[dict[str, Any]] = []
    vaults_found: set[str] = set()
    filter_lower = vault_filter.strip().lower()

    for raw_row in reader:
        if not isinstance(raw_row, dict):
            continue
        row = {str(k or "").strip().lower(): str(v or "").strip() for k, v in raw_row.items()}
        row_type = row.get("type", "")
        if row_type and row_type.lower() != "login":
            continue
        v_name = row.get("vault", "")
        if v_name:
            vaults_found.add(v_name)
        if filter_lower and v_name and v_name.lower() != filter_lower:
            continue

        title = row.get("name") or row.get("title") or ""
        urls = _split_urls_field(row.get("url") or row.get("urls") or "")
        email = row.get("email") or ""
        username = row.get("username") or ""
        password = row.get("password") or ""
        totp = row.get("totp") or ""

        if not (username or email or password):
            continue
        records.append(
            {
                "title": title,
                "urls": urls,
                "username": username,
                "email": email,
                "password": password,
                "totp": totp,
            }
        )

    return records, sorted(vaults_found)


async def import_proton_pass_export(
    vault: KeychainVault,
    file_path: Path | str,
    *,
    vault_filter: str = "",
) -> dict[str, Any]:
    """Import Proton Pass CSV, JSON, or unencrypted ZIP export into macOS Keychain."""
    path = Path(file_path).expanduser()
    if not path.exists() or not path.is_file():
        raise VaultError("Selected export file does not exist.")

    suffix = path.suffix.lower()
    records: list[dict[str, Any]] = []
    vaults_found: list[str] = []

    if suffix == ".zip":
        try:
            with zipfile.ZipFile(path, "r") as zf:
                json_names = [n for n in zf.namelist() if n.lower().endswith(".json") and not n.startswith("__MACOSX")]
                target_name = next(
                    (n for n in json_names if Path(n).name.lower() == "data.json"),
                    json_names[0] if json_names else "",
                )
                if target_name:
                    raw_json = zf.read(target_name).decode("utf-8", errors="replace")
                    parsed = json.loads(raw_json)
                    records, vaults_found = _parse_proton_pass_json_records(parsed, vault_filter=vault_filter)
                else:
                    csv_names = [n for n in zf.namelist() if n.lower().endswith(".csv") and not n.startswith("__MACOSX")]
                    if not csv_names:
                        raise VaultError("ZIP archive does not contain Proton Pass data.json or CSV.")
                    raw_csv = zf.read(csv_names[0]).decode("utf-8", errors="replace")
                    records, vaults_found = _parse_proton_pass_csv_records(raw_csv, vault_filter=vault_filter)
        except zipfile.BadZipFile as exc:
            raise VaultError("Invalid ZIP export file. If PGP-encrypted, export an unencrypted ZIP/CSV/JSON.") from exc
    elif suffix == ".json":
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise VaultError("Unable to parse JSON export file.") from exc
        records, vaults_found = _parse_proton_pass_json_records(parsed, vault_filter=vault_filter)
    elif suffix == ".csv":
        raw_csv = path.read_text(encoding="utf-8", errors="replace")
        records, vaults_found = _parse_proton_pass_csv_records(raw_csv, vault_filter=vault_filter)
    else:
        raise VaultError("Unsupported file type. Export .csv, .json, or .zip from Proton Pass.")

    imported = 0
    updated = 0
    skipped = 0
    for rec in records:
        try:
            _meta, created = await vault.add_or_update_item(
                title=str(rec.get("title") or ""),
                urls=list(rec.get("urls") or []),
                username=str(rec.get("username") or ""),
                email=str(rec.get("email") or ""),
                password=str(rec.get("password") or ""),
                totp=str(rec.get("totp") or ""),
            )
            if created:
                imported += 1
            else:
                updated += 1
        except VaultError:
            skipped += 1
        finally:
            rec["password"] = ""
            rec["totp"] = ""

    return {
        "ok": True,
        "imported": imported,
        "updated": updated,
        "skipped": skipped,
        "vaultsFound": vaults_found,
    }


class ProtonPassVault:
    """Isolated Proton Pass CLI client scoped to a single vault (requires paid Proton Pass plan)."""

    def __init__(
        self,
        *,
        vault_name: str | None = None,
        session_dir: Path | str | None = None,
        key_provider: str | None = None,
        pass_cli_bin: str | None = None,
        access_token: str | None = None,
    ) -> None:
        self._explicit_vault_name = vault_name
        raw_session_dir = session_dir or os.environ.get("PROTON_PASS_SESSION_DIR")
        self._session_dir_explicit = raw_session_dir is not None and str(raw_session_dir).strip() != ""
        self.session_dir = (
            Path(raw_session_dir).expanduser()
            if self._session_dir_explicit
            else _OPEN_MUSE_DIR / "pass-session"
        )
        self.key_provider = (key_provider or os.environ.get("PROTON_PASS_KEY_PROVIDER") or "keyring").strip()
        self.pass_cli_bin = (pass_cli_bin or os.environ.get("PASS_CLI_BIN") or "pass-cli").strip()
        self._explicit_token = access_token
        self._use_default_session_dir = False

    @property
    def vault_name(self) -> str:
        if self._explicit_vault_name:
            return self._explicit_vault_name.strip() or "OpenMuse"
        env_vals = self._merged_file_env()
        val = os.environ.get("PROTON_PASS_VAULT") or env_vals.get("PROTON_PASS_VAULT") or "OpenMuse"
        return str(val).strip() or "OpenMuse"

    @staticmethod
    def _merged_file_env() -> dict[str, str]:
        merged: dict[str, str] = {}
        for path in (_REPO_ENV_FILE, _USER_ENV_FILE):
            if path.exists():
                for k, v in dotenv_values(path).items():
                    if k and isinstance(v, str):
                        merged[k] = v
        return merged

    def _get_token(self) -> str:
        if self._explicit_token is not None:
            token = self._explicit_token.strip()
        else:
            file_env = self._merged_file_env()
            token = (
                os.environ.get("PROTON_PASS_PERSONAL_ACCESS_TOKEN")
                or os.environ.get("PROTON_PASS_AGENT_TOKEN")
                or file_env.get("PROTON_PASS_PERSONAL_ACCESS_TOKEN")
                or file_env.get("PROTON_PASS_AGENT_TOKEN")
                or ""
            ).strip()
        if not token or token.startswith(_PLACEHOLDER_TOKEN_PREFIX):
            return ""
        return token

    def _ensure_session_dir(self) -> None:
        self.session_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.session_dir, 0o700)
        except OSError:
            pass

    def _build_env(
        self,
        *,
        reason: str | None = None,
        include_token: bool = False,
        use_isolated_session: bool = True,
    ) -> dict[str, str]:
        env = dict(os.environ)
        env.pop("PROTON_PASS_PERSONAL_ACCESS_TOKEN", None)
        env.pop("PROTON_PASS_AGENT_TOKEN", None)
        extra_bins = ["/opt/homebrew/bin", "/usr/local/bin", str(Path.home() / ".local" / "bin")]
        current_path = env.get("PATH", "")
        env["PATH"] = os.pathsep.join([p for p in [*extra_bins, current_path] if p])

        if use_isolated_session:
            self._ensure_session_dir()
            env["PROTON_PASS_SESSION_DIR"] = str(self.session_dir)
        else:
            env.pop("PROTON_PASS_SESSION_DIR", None)

        if self.key_provider:
            env["PROTON_PASS_KEY_PROVIDER"] = self.key_provider
        if reason is not None:
            env["PROTON_PASS_AGENT_REASON"] = sanitize_reason(reason)
        if include_token:
            token = self._get_token()
            if token:
                env["PROTON_PASS_PERSONAL_ACCESS_TOKEN"] = token
        return env

    def _resolve_cli_bin(self) -> str | None:
        if os.path.sep in self.pass_cli_bin:
            if os.path.isfile(self.pass_cli_bin) and os.access(self.pass_cli_bin, os.X_OK):
                return self.pass_cli_bin
            return None
        search_path = os.pathsep.join(
            [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                str(Path.home() / ".local" / "bin"),
                os.environ.get("PATH", ""),
            ]
        )
        return shutil.which(self.pass_cli_bin, path=search_path)

    async def _run_pass_cli(
        self,
        args: list[str],
        *,
        reason: str | None = None,
        include_token: bool = False,
        use_isolated_session: bool | None = None,
        timeout: float = 20.0,
    ) -> tuple[int, str, str]:
        resolved_bin = self._resolve_cli_bin()
        if not resolved_bin:
            raise VaultError(
                f"Proton Pass CLI ('{self.pass_cli_bin}') is not installed or not on PATH."
            )
        isolated = (not self._use_default_session_dir) if use_isolated_session is None else use_isolated_session
        env = self._build_env(
            reason=reason,
            include_token=include_token,
            use_isolated_session=isolated,
        )
        try:
            proc = await asyncio.create_subprocess_exec(
                resolved_bin,
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            stdout_bytes, stderr_bytes = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError as exc:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            raise VaultError("Proton Pass CLI timed out.") from exc
        except OSError as exc:
            raise VaultError(f"Failed to execute Proton Pass CLI: {exc}") from exc

        return (
            proc.returncode or 0,
            stdout_bytes.decode("utf-8", errors="replace"),
            stderr_bytes.decode("utf-8", errors="replace"),
        )

    @staticmethod
    def _classify_cli_error(stderr_text: str) -> VaultError:
        lower = (stderr_text or "").lower()
        if any(
            tok in lower
            for tok in (
                "not logged",
                "no session",
                "authenticated client",
                "unauthorized",
                "expired",
                "session",
                "login",
                "unauthenticated",
            )
        ):
            return _SessionExpiredError("Proton Pass session is missing or expired.")
        if "vault" in lower and ("not found" in lower or "does not exist" in lower or "no access" in lower):
            return VaultError("Configured Proton Pass vault was not found or is not accessible to this token.")
        if "totp" in lower and ("not found" in lower or "no totp" in lower):
            return CredentialNotFoundError("No TOTP authenticator is configured on the matched vault item.")
        if "reason" in lower:
            return VaultError("Proton Pass rejected the audit reason string.")
        return VaultError("Proton Pass CLI command failed.")

    async def _login_with_token(self) -> None:
        token = self._get_token()
        if not token:
            raise VaultError(
                "Proton Pass CLI is not logged in (note: pass-cli requires a paid Proton Pass plan)."
            )
        self._use_default_session_dir = False
        rc, _stdout, _stderr = await self._run_pass_cli(
            ["login"],
            include_token=True,
            use_isolated_session=True,
            timeout=25.0,
        )
        if rc != 0:
            raise VaultError("Proton Pass authentication failed with the configured access token.")

    async def _ensure_authenticated(self, reason: str) -> None:
        token = self._get_token()
        if token:
            self._use_default_session_dir = False
            rc, _stdout, _stderr = await self._run_pass_cli(
                ["info", "--output", "json"],
                reason=reason,
                use_isolated_session=True,
                timeout=12.0,
            )
            if rc != 0:
                await self._login_with_token()
            return

        self._use_default_session_dir = False
        rc, _stdout, _stderr = await self._run_pass_cli(
            ["info", "--output", "json"],
            reason=reason,
            use_isolated_session=True,
            timeout=10.0,
        )
        if rc == 0:
            return

        if not self._session_dir_explicit:
            rc_default, _out2, _err2 = await self._run_pass_cli(
                ["info", "--output", "json"],
                reason=reason,
                use_isolated_session=False,
                timeout=10.0,
            )
            if rc_default == 0:
                self._use_default_session_dir = True
                return

        raise VaultError(
            "Proton Pass CLI is not signed in (requires paid Proton Pass plan). Switch to macOS Keychain in Settings to use the free Blind Vault."
        )

    async def _run_audited_command(self, args: list[str], *, reason: str) -> str:
        clean_reason = sanitize_reason(reason)
        await self._ensure_authenticated(clean_reason)
        rc, stdout, stderr = await self._run_pass_cli(args, reason=clean_reason, timeout=20.0)
        if rc != 0:
            classified = self._classify_cli_error(stderr)
            if isinstance(classified, _SessionExpiredError) and self._get_token():
                await self._login_with_token()
                rc, stdout, stderr = await self._run_pass_cli(args, reason=clean_reason, timeout=20.0)
                if rc == 0:
                    return stdout
                classified = self._classify_cli_error(stderr)
            raise classified
        return stdout

    async def _find_best_item(self, domain: str, *, reason: str) -> dict[str, Any]:
        target_host = normalize_host(domain)
        if not target_host:
            raise VaultError("A valid domain is required to search Proton Pass.")

        raw = await self._run_audited_command(
            ["item", "list", "--vault-name", self.vault_name, "--output", "json"],
            reason=reason,
        )
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise VaultError("Unable to parse Proton Pass item list output.") from exc

        items = _extract_items(payload)
        best_item: dict[str, Any] | None = None
        best_score = 0
        for item in items:
            score = score_item_for_domain(item, target_host)
            if score > best_score:
                best_score = score
                best_item = item

        if not best_item or best_score == 0:
            raise CredentialNotFoundError(
                f"No credential item matching '{target_host}' found in vault '{self.vault_name}'."
            )
        return best_item

    @staticmethod
    def _item_selector_args(vault_name: str, item: dict[str, Any]) -> list[str]:
        share_id = str(item.get("share_id") or "").strip()
        item_id = str(item.get("item_id") or item.get("id") or "").strip()
        title = _extract_item_title(item)
        if share_id and item_id:
            return ["--share-id", share_id, "--item-id", item_id]
        if item_id:
            return ["--vault-name", vault_name, "--item-id", item_id]
        return ["--vault-name", vault_name, "--item-title", title]

    async def get_login_credentials(self, domain: str, reason: str) -> LoginCredentials:
        clean_reason = sanitize_reason(reason)
        matched = await self._find_best_item(domain, reason=clean_reason)
        item_title = _extract_item_title(matched) or normalize_host(domain)
        selector_args = self._item_selector_args(self.vault_name, matched)

        raw = await self._run_audited_command(
            ["item", "view", *selector_args, "--output", "json"],
            reason=clean_reason,
        )
        try:
            view_payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise VaultError("Unable to parse Proton Pass item details.") from exc

        username_str, email_str, password_str = _extract_login_fields(view_payload)
        view_payload = None
        raw = ""

        creds = LoginCredentials(
            item_title=item_title,
            username=SecretText(username_str),
            email=SecretText(email_str),
            password=SecretText(password_str),
            share_id=str(matched.get("share_id") or "").strip() or None,
            item_id=str(matched.get("item_id") or matched.get("id") or "").strip() or None,
        )
        username_str = ""
        email_str = ""
        password_str = ""

        if creds.password.is_empty and creds.username.is_empty and creds.email.is_empty:
            creds.wipe()
            raise CredentialNotFoundError(
                f"Matched item '{item_title}' does not contain login fields."
            )
        return creds

    async def get_totp_code(self, domain: str, reason: str) -> SecretText:
        clean_reason = sanitize_reason(reason)
        matched = await self._find_best_item(domain, reason=clean_reason)
        selector_args = self._item_selector_args(self.vault_name, matched)

        raw = await self._run_audited_command(
            ["item", "totp", *selector_args, "--output", "json"],
            reason=clean_reason,
        )
        code = _extract_totp_code(raw)
        raw = ""
        if not code:
            raise CredentialNotFoundError(
                f"No TOTP code available for '{normalize_host(domain)}' in vault '{self.vault_name}'."
            )
        return SecretText(code)

    async def list_vault_names(self) -> list[str]:
        await self._ensure_authenticated("List accessible Proton Pass vault names")
        rc, stdout, _stderr = await self._run_pass_cli(["vault", "list", "--output", "json"], timeout=10.0)
        if rc != 0:
            return []
        try:
            vaults = _extract_items(json.loads(stdout))
            names = [
                str(v.get("name") or (v.get("content") or {}).get("name") or "").strip()
                for v in vaults
            ]
            return [n for n in names if n]
        except json.JSONDecodeError:
            return []

    async def check_status(self) -> dict[str, Any]:
        resolved_bin = self._resolve_cli_bin()
        installed = resolved_bin is not None
        token_configured = bool(self._get_token())
        result: dict[str, Any] = {
            "backend": "proton-pass",
            "installed": installed,
            "cliVersion": "",
            "tokenConfigured": token_configured,
            "authMode": "pat" if token_configured else "none",
            "connected": False,
            "vaultName": self.vault_name,
            "vaults": [],
            "itemCount": 0,
            "message": "",
        }
        if not installed:
            result["message"] = "pass-cli not installed"
            return result

        try:
            v_rc, ver_out, _ = await self._run_pass_cli(["--version"], timeout=5.0)
            if v_rc == 0:
                result["cliVersion"] = ver_out.strip().splitlines()[0]

            await self._ensure_authenticated("Check Open Muse Proton Pass connection status")
            result["authMode"] = "pat" if token_configured else "interactive"

            vault_names = await self.list_vault_names()
            result["vaults"] = vault_names
            if vault_names and self.vault_name not in vault_names:
                result["connected"] = False
                result["message"] = f"Vault '{self.vault_name}' not found (available: {', '.join(vault_names[:3])})"
                return result

            result["connected"] = True
            result["message"] = f"Connected ({self.vault_name})"
            return result
        except VaultError as exc:
            result["message"] = "Sign-in required" if not token_configured else str(exc)
            return result


class OpenMuseVault:
    """Unified Blind Vault selecting macOS Keychain (free default) or Proton Pass CLI."""

    def __init__(
        self,
        *,
        backend: str | None = None,
        keychain: KeychainVault | None = None,
        proton_pass: ProtonPassVault | None = None,
    ) -> None:
        self._explicit_backend = backend
        self.keychain = keychain or KeychainVault()
        self.proton_pass = proton_pass or ProtonPassVault()

    @property
    def backend(self) -> str:
        if self._explicit_backend in ("keychain", "proton-pass"):
            return self._explicit_backend
        env_backend = (os.environ.get("OPEN_MUSE_VAULT_BACKEND") or "").strip().lower()
        if env_backend in ("keychain", "proton-pass"):
            return env_backend
        try:
            if _CONFIG_FILE.exists():
                cfg = json.loads(_CONFIG_FILE.read_text(encoding="utf-8"))
                cfg_backend = str(cfg.get("vaultBackend") or "").strip().lower()
                if cfg_backend in ("keychain", "proton-pass"):
                    return cfg_backend
        except Exception:
            pass
        return "keychain" if sys.platform == "darwin" else "proton-pass"

    def _active(self) -> KeychainVault | ProtonPassVault:
        return self.keychain if self.backend == "keychain" else self.proton_pass

    async def get_login_credentials(self, domain: str, reason: str) -> LoginCredentials:
        return await self._active().get_login_credentials(domain, reason)

    async def get_totp_code(self, domain: str, reason: str) -> SecretText:
        return await self._active().get_totp_code(domain, reason)

    async def check_status(self) -> dict[str, Any]:
        return await self._active().check_status()


async def _cli_main() -> int:
    args = sys.argv[1:]
    vault = OpenMuseVault()

    if "--status" in args:
        status = await vault.check_status()
        sys.stdout.write(json.dumps(status) + "\n")
        return 0

    if "--list-vaults" in args:
        try:
            names = await vault.proton_pass.list_vault_names()
            sys.stdout.write(json.dumps({"vaults": names}) + "\n")
        except VaultError as exc:
            sys.stdout.write(json.dumps({"vaults": [], "error": str(exc)}) + "\n")
        return 0

    if "--list-items" in args:
        items = await vault.keychain.list_items()
        sys.stdout.write(json.dumps({"items": items}) + "\n")
        return 0

    if "--add-stdin" in args:
        raw_in = sys.stdin.read()
        try:
            payload = json.loads(raw_in)
            item, created = await vault.keychain.add_or_update_item(
                title=str(payload.get("title") or ""),
                domain=str(payload.get("domain") or ""),
                urls=[str(payload["url"])] if payload.get("url") else None,
                username=str(payload.get("username") or ""),
                email=str(payload.get("email") or ""),
                password=str(payload.get("password") or ""),
                totp=str(payload.get("totp") or ""),
            )
            sys.stdout.write(json.dumps({"ok": True, "created": created, "item": item}) + "\n")
            return 0
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
            return 1

    if "--delete-id" in args:
        idx = args.index("--delete-id")
        target_id = args[idx + 1] if idx + 1 < len(args) else ""
        deleted = await vault.keychain.delete_item(target_id)
        sys.stdout.write(json.dumps({"ok": deleted}) + "\n")
        return 0 if deleted else 1

    if "--import-file" in args:
        idx = args.index("--import-file")
        file_path = args[idx + 1] if idx + 1 < len(args) else ""
        vault_filter = ""
        if "--vault-filter" in args:
            f_idx = args.index("--vault-filter")
            vault_filter = args[f_idx + 1] if f_idx + 1 < len(args) else ""
        try:
            result = await import_proton_pass_export(
                vault.keychain,
                file_path,
                vault_filter=vault_filter,
            )
            sys.stdout.write(json.dumps(result) + "\n")
            return 0
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
            return 1

    return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_cli_main()))
