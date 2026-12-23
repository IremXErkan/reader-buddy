"""On-demand outbound-only home GPU worker for the VPS text-layer queue.

It claims text-layer jobs (some pages of a PDF at the Dengeli or En yüksek level) that the VPS assigned to
"Bilgisayarım", downloads the PDF, makes the text of those pages with the shared pipeline
(node local/text-layer/cli.mjs --plan: PP-OCR, Tesseract, GLM-OCR on CUDA for En yüksek's formulas) and sends the
plan back; the VPS writes the text-layer PDF. It reads in the job's language ("auto": detected among the Tesseract
languages installed here; a named language must be installed here, otherwise the job fails with that reason).
Models load inside that pipeline only while a job runs and are released when it ends.
"""

import argparse
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import quote, urlsplit

import httpx
from dotenv import load_dotenv

PIPELINE_VERSION = 29
ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "local" / "text-layer" / "cli.mjs"
TESSDATA = ROOT / "compute" / "tessdata"
TIERS = {"low": "Ekonomik", "mid": "Dengeli", "high": "En yüksek"}
# "auto", or Tesseract language codes joined by "+" ("tur", "tur+eng", "chi_sim"); the same rule as tesseract.mjs.
LANGUAGE = re.compile(r"auto|[a-z]{3}(?:_[a-z]{2,8})?(?:\+[a-z]{3}(?:_[a-z]{2,8})?){0,3}")
STAGES = {"extract": "sayfalar inceleniyor", "page": "sayfa okunuyor", "layout": "düzen çıkarılıyor", "read": "metin okunuyor",
          "finish": "tamamlanıyor"}


class WorkerError(Exception):
    pass


class ApiError(WorkerError):
    pass


class LeaseLost(WorkerError):
    pass


class ResultRejected(WorkerError):
    """The VPS could not use this job's plan and kept its pages as failed with the reason."""
    pass


def number(name, default, minimum=0.1):
    try:
        value = float(os.environ.get(name, default))
    except ValueError:
        raise WorkerError(f"{name} must be a number.") from None
    if not math.isfinite(value) or value < minimum:
        raise WorkerError(f"{name} must be at least {minimum}.")
    return value


def page_ranges(pages):
    """[1, 2, 3, 7] -> "1-3,7" (the CLI's --pages syntax)."""
    ranges = []
    for page in pages:
        if ranges and page == ranges[-1][1] + 1:
            ranges[-1][1] = page
        else:
            ranges.append([page, page])
    return ",".join(str(a) if a == b else f"{a}-{b}" for a, b in ranges)


def node_executable():
    node = os.environ.get("READER_NODE") or shutil.which("node")
    if not node:
        raise WorkerError("Node.js bulunamadı: Node 22/24 kurun veya READER_NODE ile yolunu verin.")
    if not CLI.is_file() or not (ROOT / "local" / "node_modules" / "pdf-lib").is_dir():
        raise WorkerError("local/node_modules eksik: depo kökünde `npm --prefix local ci --omit=dev` çalıştırın.")
    return node


def ocr_python():
    """The Python that runs GLM-OCR for the pipeline: OCR_PYTHON, else this worker's own environment."""
    return os.environ.get("OCR_PYTHON") or sys.executable


class MemoryLimit:
    """Windows: the pipeline's processes (Node and the OCR Python it starts later, which joins the same job object)
    may commit at most `limit` bytes together; an allocation beyond it fails inside the pipeline instead of the
    computer's other programs (GENKI's 392 pages once took 9 GB of RAM and 13 GB of GPU-backed commit). Windows
    counts the GPU memory CUDA keeps as committed memory, so the limit is the RAM budget plus OCR_GPU_MEMORY_GB."""
    def __init__(self, limit):
        import ctypes
        from ctypes import wintypes

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class Extended(ctypes.Structure):
            _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", ctypes.c_uint64 * 6),
                        ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]
        self.ctypes, self.Extended, self.limit = ctypes, Extended, limit
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel32.OpenProcess.restype = wintypes.HANDLE
        self.job = self.kernel32.CreateJobObjectW(None, None)
        info = Extended()
        # JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (the pipeline ends with this worker)
        info.BasicLimitInformation.LimitFlags = 0x200 | 0x2000
        info.JobMemoryLimit = limit
        if not self.job or not self.kernel32.SetInformationJobObject(wintypes.HANDLE(self.job), 9, ctypes.byref(info), ctypes.sizeof(info)):
            raise WorkerError(f"Bellek sınırı kurulamadı (Windows hata {ctypes.get_last_error()}); TEXT_LAYER_RAM_GB=0 kapatır.")

    def add(self, pid):
        process = self.kernel32.OpenProcess(0x0100 | 0x0001, False, pid)   # PROCESS_SET_QUOTA | PROCESS_TERMINATE
        try:
            if not process or not self.kernel32.AssignProcessToJobObject(self.ctypes.c_void_p(self.job), self.ctypes.c_void_p(process)):
                raise WorkerError(f"Bellek sınırı uygulanamadı (Windows hata {self.ctypes.get_last_error()}); TEXT_LAYER_RAM_GB=0 kapatır.")
        finally:
            if process:
                self.kernel32.CloseHandle(self.ctypes.c_void_p(process))

    def peak(self):
        info = self.Extended()
        self.kernel32.QueryInformationJobObject(self.ctypes.c_void_p(self.job), 9, self.ctypes.byref(info), self.ctypes.sizeof(info), None)
        return info.PeakJobMemoryUsed

    def close(self):
        self.kernel32.CloseHandle(self.ctypes.c_void_p(self.job))


def gpu_memory_gb():
    """GPU memory (GB) the OCR process may keep: OCR_GPU_MEMORY_GB, default 6 (document-ocr-worker.py applies it)."""
    return number("OCR_GPU_MEMORY_GB", 6, minimum=0.5)


def memory_limit():
    """The pipeline's memory limit in bytes (Windows), or None: TEXT_LAYER_RAM_GB (default 8; 0 = no limit) of RAM
    plus, on CUDA, the GPU memory the OCR process may keep."""
    ram = number("TEXT_LAYER_RAM_GB", 8, minimum=0)
    if not ram or sys.platform != "win32":
        return None
    gpu = gpu_memory_gb() if os.environ.get("OCR_DEVICE", "cuda") != "cpu" else 0
    return int((ram + gpu) * 2 ** 30)


class SshTunnel:
    """Optional encrypted outbound transport for a VPS without an HTTPS proxy."""
    def __init__(self, stopping):
        self.child = None
        self.url = None
        host = os.environ.get("SSH_HOST", "").strip()
        if not host:
            return
        user = os.environ.get("SSH_USER", "ubuntu").strip()
        key = Path(os.environ.get("SSH_KEY_FILE", "")).expanduser()
        if not key.is_absolute() and not key.is_file() and (ROOT / key).is_file():
            key = ROOT / key
        if not user or not key.is_file() or host.startswith("-") or any(c.isspace() for c in host + user):
            raise WorkerError("SSH_HOST, SSH_USER and an existing SSH_KEY_FILE are required for the tunnel.")
        port = int(number("SSH_PORT", 22, minimum=1))
        remote_port = int(number("SSH_REMOTE_PORT", 3000, minimum=1))
        if port > 65535 or remote_port > 65535:
            raise WorkerError("SSH ports must be between 1 and 65535.")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            local_port = listener.getsockname()[1]
        command = ["ssh", "-N", "-T", "-i", str(key), "-p", str(port),
                   "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                   "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=15",
                   "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
                   "-L", f"127.0.0.1:{local_port}:127.0.0.1:{remote_port}", f"{user}@{host}"]
        try:
            self.child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                          stderr=subprocess.PIPE, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if stopping.is_set():
                    raise InterruptedError("Stopped while opening the SSH tunnel.")
                if self.child.poll() is not None:
                    details = self.child.stderr.read().decode("utf-8", errors="replace").strip()
                    raise WorkerError(f"SSH tunnel failed: {details[:1000]}")
                try:
                    with socket.create_connection(("127.0.0.1", local_port), timeout=0.2):
                        self.url = f"http://127.0.0.1:{local_port}"
                        print("Using an encrypted outbound SSH tunnel; bearer token stays inside SSH.", file=sys.stderr)
                        return
                except OSError:
                    stopping.wait(0.1)
            raise WorkerError("SSH tunnel did not become ready; check host key, SSH key permissions and connectivity.")
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.child is not None:
            if self.child.poll() is None:
                self.child.terminate()
                try:
                    self.child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.child.kill()
                    self.child.wait()
            self.child.stderr.close()
            self.child = None


class Api:
    def __init__(self, base_url=None):
        self.url = (base_url or os.environ.get("VPS_URL", "")).strip().rstrip("/")
        self.secret = os.environ.get("WORKER_SECRET", "").strip()
        parts = urlsplit(self.url)
        if not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
            raise WorkerError("VPS_URL must be an HTTPS base URL without credentials, query, or fragment.")
        try:
            loopback = parts.hostname.lower() == "localhost" or ipaddress.ip_address(parts.hostname).is_loopback
        except ValueError:
            loopback = parts.hostname.lower() == "localhost"
        unsafe = os.environ.get("ALLOW_UNSAFE_HTTP", "false").lower() == "true"
        if parts.scheme != "https" and not (parts.scheme == "http" and (loopback or unsafe)):
            raise WorkerError("HTTPS is required except loopback HTTP or explicit ALLOW_UNSAFE_HTTP=true.")
        if not self.secret or "\n" in self.secret or "\r" in self.secret:
            raise WorkerError("WORKER_SECRET must be a nonempty bearer secret.")
        self.timeout = httpx.Timeout(number("VPS_READ_TIMEOUT_SECONDS", 120),
                                     connect=number("VPS_CONNECT_TIMEOUT_SECONDS", 15),
                                     write=number("VPS_WRITE_TIMEOUT_SECONDS", 120),
                                     pool=number("VPS_CONNECT_TIMEOUT_SECONDS", 15))
        self.client = self.new_client()

    def new_client(self):
        return httpx.Client(timeout=self.timeout, headers={"Authorization": f"Bearer {self.secret}"},
                            follow_redirects=False)

    def endpoint(self, job, action):
        return f"/api/compute/text-layer/jobs/{quote(str(job['id']), safe='')}/{action}"

    def request(self, method, path, payload=None, client=None):
        try:
            response = (client or self.client).request(method, self.url + path, json=payload)
        except httpx.HTTPError:
            raise ApiError(f"VPS {method} request failed (network/TLS/timeout); check connectivity and timeout settings.") from None
        if response.status_code in (404, 409, 410):
            err = LeaseLost(f"VPS rejected job ownership or freshness (HTTP {response.status_code}).")
            err.status_code = response.status_code
            raise err
        if response.status_code >= 300:
            try:
                reason = str(response.json().get("error") or "")[:500].replace(self.secret, "[redacted]")
            except (ValueError, AttributeError):
                reason = ""
            detail = f": {reason}" if reason else "."
            if response.status_code == 422:
                raise ResultRejected(f"VPS could not use the text of these pages (HTTP 422){detail}")
            raise ApiError(f"VPS {method} request rejected (HTTP {response.status_code}){detail}")
        return response

    def claim(self):
        try:
            response = self.request("GET", "/api/compute/text-layer/jobs")
        except LeaseLost:
            raise WorkerError("This VPS has no text-layer queue; update the VPS server.") from None
        if response.status_code == 204:
            return None
        try:
            job = response.json()
            if job["pipelineVersion"] != PIPELINE_VERSION:
                raise WorkerError(f"VPS text-layer pipeline version {job['pipelineVersion']} differs from this worker ({PIPELINE_VERSION}); update both.")
            if job["tier"] not in TIERS or not job["pages"] or not all(isinstance(p, int) and p >= 1 for p in job["pages"]):
                raise ValueError()
            job["language"] = job.get("language") or "auto"
            if not isinstance(job["language"], str) or not LANGUAGE.fullmatch(job["language"]):
                raise ValueError()
            if not isinstance(job["leaseToken"], str) or not job["leaseToken"]:
                raise ValueError()
            if job["inputUrl"] != self.endpoint(job, "input") or not job["bookId"]:
                raise ValueError()
            if not math.isfinite(float(job["leaseSeconds"])) or float(job["leaseSeconds"]) <= 0:
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise WorkerError("VPS returned an invalid text-layer claim.") from None
        return job

    # The computer-mode queue as the VPS sees it: one entry per book, counted in pages.
    def queue(self):
        try:
            data = self.request("GET", "/api/compute/queue").json()
            if not isinstance(data.get("books"), list) or not isinstance(data.get("totals"), dict):
                raise ValueError()
        except (ValueError, AttributeError):
            raise WorkerError("VPS returned an invalid queue overview; update the VPS server.") from None
        except LeaseLost:
            raise WorkerError("This VPS has no queue overview yet; update the VPS server.") from None
        return data

    def retry_failed(self, book_id=None):
        payload = {} if book_id is None else {"bookId": book_id}
        try:
            return int(self.request("POST", "/api/compute/queue/retry", payload).json()["retried"])
        except LeaseLost:
            raise WorkerError("This VPS cannot retry failed jobs yet; update the VPS server.") from None
        except (ValueError, KeyError, TypeError):
            raise WorkerError("VPS returned an invalid retry answer.") from None

    def download(self, job, target, check):
        try:
            with self.client.stream("GET", self.url + job["inputUrl"],
                                    headers={"X-Compute-Lease": job["leaseToken"]}) as response:
                if response.status_code in (404, 409, 410):
                    raise LeaseLost("PDF input lease or source is no longer valid.")
                if response.status_code != 200:
                    raise ApiError(f"PDF input download rejected (HTTP {response.status_code}).")
                with target.open("wb") as output:
                    for chunk in response.iter_bytes(1024 * 1024):
                        check()
                        output.write(chunk)
        except httpx.HTTPError:
            raise ApiError("PDF input download failed (network/TLS/timeout).") from None

    def close(self):
        self.client.close()


class Lease:
    """Keeps the job's lease alive: the latest pipeline progress is sent at least every 30 seconds, and the pages
    finished meanwhile at most once a minute, so they can be read on the VPS while the rest are made."""
    def __init__(self, api, job, claim_started):
        self.api, self.job = api, job
        self.seconds = float(job["leaseSeconds"])
        self.deadline = claim_started + self.seconds
        self.progress = None
        self.pending = []           # {"plan", "report"} of pages finished meanwhile, not yet sent
        self.pending_lock = threading.Lock()
        self.partial_sent = time.monotonic()
        self.partial_off = False    # the run ended, or the VPS takes no partial pages: the result carries them all
        self.done = threading.Event()
        self.lost = threading.Event()
        self.thread = threading.Thread(target=self.heartbeat, name="compute-lease", daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def check(self):
        if self.lost.is_set() or time.monotonic() >= self.deadline:
            raise LeaseLost("Compute lease expired or was rejected; result cannot be delivered.")

    def heartbeat(self):
        delay = min(30, self.seconds / 3)
        with self.api.new_client() as client:
            while not self.done.wait(delay):
                started = time.monotonic()
                try:
                    self.check()
                    response = self.api.request("POST", self.api.endpoint(self.job, "progress"),
                                                {"leaseToken": self.job["leaseToken"], "progress": self.progress}, client=client)
                    seconds = float(response.json()["leaseSeconds"])
                    if not math.isfinite(seconds) or seconds <= 0:
                        raise ValueError()
                    self.seconds = seconds
                    self.deadline = started + seconds
                    delay = min(30, seconds / 3)
                    self.send_partial(client)
                except LeaseLost:
                    self.lost.set()
                    return
                except (WorkerError, ValueError, KeyError, TypeError):
                    print("Lease renewal failed; retrying while the existing lease remains valid.", file=sys.stderr)
                    delay = min(3, max(0.1, self.deadline - time.monotonic()))
                    if time.monotonic() >= self.deadline:
                        self.lost.set()
                        return

    def __exit__(self, *_):
        self.done.set()
        self.thread.join()

    def add_partial(self, partial):
        with self.pending_lock:
            self.pending.append(partial)

    def send_partial(self, client):
        if self.partial_off or time.monotonic() - self.partial_sent < 60:
            return
        with self.pending_lock:
            batch, self.pending = self.pending, []
        if not batch:
            return
        try:
            payload = {"leaseToken": self.job["leaseToken"],
                       "plan": {"pages": [page for item in batch for page in item["plan"]["pages"]]},
                       "report": {**batch[-1]["report"], "pageQuality": [q for item in batch for q in item["report"]["pageQuality"]]}}
        except (KeyError, TypeError):
            return
        try:
            self.api.request("POST", self.api.endpoint(self.job, "partial"), payload, client=client)
            self.partial_sent = time.monotonic()
        except LeaseLost as error:
            if getattr(error, "status_code", None) == 404:
                self.partial_off = True
            else:
                self.lost.set()
        except WorkerError as error:
            print(f"Finished pages not sent yet: {error}", file=sys.stderr)
            with self.pending_lock:
                self.pending[:0] = batch


def make_text(job, source, output, check, on_progress=lambda progress: None, on_partial=lambda partial: None):
    """Run the shared pipeline on the downloaded PDF; returns {plan, report}. Stopping kills the run."""
    environment = {**os.environ, "OCR_PYTHON": ocr_python(), "OCR_DEVICE": os.environ.get("OCR_DEVICE", "cuda"),
                   "OCR_GPU_MEMORY_GB": f"{gpu_memory_gb():g}", "PYTHONIOENCODING": "utf-8"}
    limit = memory_limit()
    guard = MemoryLimit(limit) if limit else None
    # Tesseract's language models from Kurulum (compute/tessdata) unless TESSDATA_DIR names other ones.
    if not environment.get("TESSDATA_DIR") and any(TESSDATA.glob("*.traineddata")):
        environment["TESSDATA_DIR"] = str(TESSDATA)
    command = [node_executable(), str(CLI), str(source), str(output), f"--tier={job['tier']}",
               f"--lang={job.get('language') or 'auto'}", f"--pages={page_ranges(job['pages'])}", "--plan"]
    popen_kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {"start_new_session": True}
    child = subprocess.Popen(command, cwd=ROOT, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", **popen_kwargs)

    def kill_tree():
        if child.poll() is not None:
            return
        if os.name == "nt":
            try:
                subprocess.run([os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "taskkill.exe"),
                                "/pid", str(child.pid), "/t", "/f"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=10, check=False)
                return
            except Exception:
                pass
        else:
            try:
                os.killpg(child.pid, signal.SIGKILL)
                return
            except Exception:
                pass
        child.kill()

    try:
        # Node starts the OCR Python only at its first request, after this: that process joins the job too.
        if guard:
            guard.add(child.pid)
    except BaseException:
        kill_tree()
        child.wait()
        if guard:
            guard.close()
        raise
    errors = []

    def read_progress():
        prefix = "__READER_IPC__"
        for raw_line in child.stderr:
            line = raw_line[len(prefix):] if raw_line.startswith(prefix) else raw_line
            try:
                data = json.loads(line)
            except ValueError:
                data = None
            if isinstance(data, dict) and data.get("progress"):
                on_progress(data["progress"])
            elif isinstance(data, dict) and data.get("partial"):
                on_partial(data["partial"])
            else:
                errors.append(raw_line.rstrip())
                del errors[:-40]
    reader = threading.Thread(target=read_progress, name="text-layer-progress", daemon=True)
    reader.start()
    try:
        while child.poll() is None:
            try:
                check()
            except BaseException:
                kill_tree()
                raise
            time.sleep(0.5)
    finally:
        child.wait()
        reader.join(5)
        peak = guard.peak() if guard else 0
        if guard:
            guard.close()
    if child.returncode != 0:
        detail = "\n".join(line for line in errors if line)[-1500:] or f"exit {child.returncode}"
        if guard and peak >= 0.98 * limit:
            raise WorkerError(f"Metin hattı bellek sınırına ulaştı ({limit / 2 ** 30:g} GB: TEXT_LAYER_RAM_GB + "
                              f"OCR_GPU_MEMORY_GB): {detail}")
        raise WorkerError("Metin hattı başarısız: " + detail)
    return json.loads(output.read_text(encoding="utf-8"))


def finish(api, job, lease, payload):
    attempts = int(number("VPS_DELIVERY_ATTEMPTS", 3, minimum=1))
    for attempt in range(attempts):
        lease.check()
        try:
            api.request("POST", api.endpoint(job, "complete"), {"leaseToken": job["leaseToken"], **payload})
            return
        except (LeaseLost, ResultRejected):
            # Final answers: a retry would only meet the job the VPS already ended.
            raise
        except WorkerError:
            if attempt + 1 == attempts:
                raise
            print("Completion delivery failed; retrying the same idempotent lease result.", file=sys.stderr)
            time.sleep(min(2 ** attempt, 5))


def fail(api, job, message, requeue):
    try:
        api.request("POST", api.endpoint(job, "fail"),
                    {"leaseToken": job["leaseToken"], "error": message, "requeue": requeue})
    except WorkerError as error:
        print(f"Could not release active job: {error} Server lease expiry will recover it.", file=sys.stderr)


def describe_event(event, data):
    """One line about the worker's progress, for the console and the window's log."""
    job = data.get("job") or {}
    pages = f"sayfa {page_ranges(job.get('pages') or [])}".replace(",", ", ")
    if event == "connected":
        return f"VPS'ye bağlanıldı ({data['via']})."
    if event == "claimed":
        language = job.get("language")
        level = TIERS.get(job.get("tier"), "") + (f", dil {language}" if language not in (None, "auto") else "")
        return f"{job.get('title') or job.get('bookId')} · {pages} ({level}) işleniyor; modeller yükleniyor..."
    if event == "progress":
        progress = data.get("progress") or {}
        stage = STAGES.get(progress.get("stage"), progress.get("stage") or "")
        total = progress.get("total")
        return f"  {stage} {progress.get('done')}/{total}" if total else f"  {stage}"
    if event == "completed":
        return f"{pages.capitalize()} tamamlandı ({data['elapsed_ms'] / 1000:.1f} sn)."
    if event == "failed":
        return f"{pages.capitalize()} başarısız: {data['error']}"
    if event == "released":
        return f"Durduruldu; {pages} kuyruğa geri bırakıldı."
    if event == "drained":
        return "Kuyruk boşaldı." + (" Bazı işler hatalı; yeniden deneyebilirsiniz." if data.get("failed") else "")
    if event == "stopped":
        return "İşçi durduruldu."
    if event == "waiting":
        return f"Kuyruk boş; {data['minutes']:g} dakika sonra yeniden bakılacak (Ctrl+C ile çıkış)."
    if event == "error":
        return "Hata: " + data["error"]
    return None


def print_event(event, **data):
    if event == "progress" and data.get("progress", {}).get("stage") == "read":
        return  # Reading progress is too chatty for the console; the window shows it as a bar.
    message = describe_event(event, data)
    if message:
        print(message, file=sys.stderr if event in ("failed", "error") else sys.stdout, flush=True)


def drain(api, stopping, report=print_event, titles=None):
    """Process computer-mode jobs until the queue is empty (0/1) or the worker stops (130)."""
    failed = False
    titles = titles or {}
    node_executable()  # A missing runtime is a setup problem, not a failed job.
    while not stopping.is_set():
        started = time.monotonic()
        job = api.claim()
        if job is None:
            report("drained", failed=failed)
            return 1 if failed else 0
        visible = {"id": job["id"], "bookId": job["bookId"], "pages": job["pages"], "tier": job["tier"], "language": job["language"],
                   "title": titles.get(job["bookId"])}
        report("claimed", job=visible)
        with tempfile.TemporaryDirectory(prefix="reader-compute-") as directory, Lease(api, job, started) as lease:
            def check():
                lease.check()
                if stopping.is_set():
                    raise InterruptedError("Worker stopping; active job released.")

            def progress(value):
                lease.progress = value
                report("progress", job=visible, progress=value)
            try:
                source = Path(directory) / "input.pdf"
                api.download(job, source, check)
                payload = make_text(job, source, Path(directory) / "plan.json", check, progress, lease.add_partial)
                lease.partial_off = True
            except InterruptedError:
                fail(api, job, "Worker stopped by user.", True)
                report("released", job=visible)
                return 130
            except LeaseLost:
                raise
            except ApiError as error:
                fail(api, job, str(error), True)
                raise
            except Exception as error:
                # Pipeline/source failures are permanent for this attempt, never silently CPU-retried.
                message = str(error).replace(api.secret, "[redacted]").replace(job["leaseToken"], "[redacted]")
                fail(api, job, message[:2000], False)
                report("failed", job=visible, error=message)
                failed = True
                continue
            try:
                finish(api, job, lease, payload)
            except ResultRejected as error:
                # The VPS kept these pages as failed with its reason; continue with the next job.
                report("failed", job=visible, error=str(error))
                failed = True
                continue
            except WorkerError:
                fail(api, job, "Completion delivery failed or lease was lost.", True)
                raise
            report("completed", job=visible, elapsed_ms=(time.monotonic() - started) * 1000)
    report("stopped")
    return 130


def queue_titles(queue):
    return {book["bookId"]: book.get("title") or book["bookId"] for book in queue.get("books", [])}


def format_queue(queue):
    """The computer-mode queue as a small console table (counts are pages)."""
    books = [book for book in queue["books"] if any(book["counts"].get(key) for key in ("pending", "processing", "failed"))]
    totals = queue["totals"]
    lines = [f"Bilgisayar metin kuyruğu (sayfa): {totals['pending']} bekliyor · {totals['processing']} işleniyor · "
             f"{totals['completed']} tamamlandı · {totals['failed']} hatalı"]
    if not books:
        lines.append("İşlenecek sayfa yok. VPS okuyucusunda PDF Ayarlar → “Sayfaların metnini üret” bölümünden "
                     "işleme yeri olarak “Bilgisayarım” seçerek iş ekleyin.")
    for book in books:
        counts = book["counts"]
        lines.append(f"  - {book.get('title') or book['bookId']}: {counts['pending']} bekliyor, {counts['processing']} işleniyor, "
                     f"{counts['completed']} tamamlandı, {counts['failed']} hatalı")
        for failure in book.get("failed", [])[:3]:
            lines.append(f"      sayfa {page_ranges(failure['pages'])}: {failure['error'][:160]}")
    return "\n".join(lines)


def watch(api, stopping, minutes, report=print_event):
    """Keep checking the queue; models load only inside a running job."""
    interval = max(0.5, float(minutes)) * 60
    while not stopping.is_set():
        try:
            queue = api.queue()
        except ApiError as error:
            report("error", error=str(error))
            queue = None
        if queue and queue["totals"]["pending"] > 0:
            code = drain(api, stopping, report, queue_titles(queue))
            if code == 130 or stopping.is_set():
                return 130
            continue
        report("waiting", minutes=float(minutes))
        stopping.wait(interval)
    report("stopped")
    return 130


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=Path(__file__).with_name(".env"))
    parser.add_argument("--status", action="store_true", help="Show the VPS computer-mode queue and exit; no model is loaded.")
    parser.add_argument("--retry-failed", action="store_true", help="Queue failed computer-mode jobs again, show the queue and exit.")
    parser.add_argument("--watch", type=float, metavar="MINUTES",
                        help="Keep checking the queue every MINUTES and process new jobs.")
    args = parser.parse_args()
    load_dotenv(args.env_file, override=False)
    stopping = threading.Event()

    def stop(_signum, _frame):
        stopping.set()
        print("Stop requested; the running job is released back to the queue.", file=sys.stderr)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    api = tunnel = None
    try:
        tunnel = SshTunnel(stopping)
        api = Api(tunnel.url)
        if args.status or args.retry_failed:
            if args.retry_failed:
                print(f"{api.retry_failed()} hatalı iş yeniden kuyruğa alındı.")
            print(format_queue(api.queue()))
            return 0
        if args.watch is not None:
            return watch(api, stopping, args.watch)
        titles = {}
        try:
            titles = queue_titles(api.queue())
        except WorkerError:
            pass  # Book titles are only for the log.
        return drain(api, stopping, titles=titles)
    except InterruptedError:
        return 130
    except Exception as error:
        message = str(error)
        if api is not None:
            message = message.replace(api.secret, "[redacted]")
        print(f"Compute worker failed: {message}", file=sys.stderr)
        return 1
    finally:
        if api is not None:
            api.close()
        if tunnel is not None:
            tunnel.close()


if __name__ == "__main__":
    raise SystemExit(main())
