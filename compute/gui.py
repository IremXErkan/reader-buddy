"""Reader OCR window: the home computer's view of the VPS text-layer queue (pages assigned to "Bilgisayarım").

It shows which books wait for this computer, processes them with the same job loop as worker.py (same
transport, lease and delivery rules) and can keep watching the queue. "Durdur" and closing the window stop the
running job and put its pages back in the queue. Models load inside a running job only.
"""

import argparse
import os
import queue
import shutil
import sys
import threading
import time
from pathlib import Path
import tkinter as tk
from tkinter import messagebox, ttk

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import worker  # noqa: E402  The command line worker owns the transport, engine and job loop.
from dotenv import load_dotenv  # noqa: E402

POLL_MS = 200
WATCH_MINUTES = 5


class Session:
    """Works in a background thread and reports to the window only through events."""

    def __init__(self, events):
        self.events = events
        self.commands = queue.Queue()
        self.stopping = threading.Event()  # ends the current processing run
        self.closing = threading.Event()   # ends the session
        self.watch_minutes = None
        self.last_check = 0.0
        self.tunnel = None
        self.api = None
        self.thread = threading.Thread(target=self.run, name="reader-compute-session", daemon=True)

    def post(self, kind, **data):
        self.events.put((kind, data))

    def report(self, event, **data):
        self.post("event", event=event, data=data)

    def redact(self, text):
        secret = os.environ.get("WORKER_SECRET", "")
        return text.replace(secret, "[gizli]") if secret else text

    def disconnect(self):
        if self.api is not None:
            self.api.close()
        if self.tunnel is not None:
            self.tunnel.close()
        self.api = self.tunnel = None

    def ensure_api(self):
        if self.api is not None:
            child = self.tunnel.child if self.tunnel else None
            if child is None or child.poll() is None:
                return self.api
            self.disconnect()  # The SSH tunnel ended: connect again.
        self.post("state", text="VPS'ye bağlanılıyor…")
        tunnel = worker.SshTunnel(self.closing)
        try:
            api = worker.Api(tunnel.url)
        except BaseException:
            tunnel.close()
            raise
        self.tunnel, self.api = tunnel, api
        host = os.environ.get("SSH_HOST", "").strip()
        self.post("connected", via=f"şifreli SSH tüneli · {host}" if tunnel.url else api.url)
        return api

    def refresh(self):
        overview = self.ensure_api().queue()
        self.last_check = time.monotonic()
        self.post("queue", queue=overview)
        return overview

    def process(self):
        overview = self.refresh()
        if overview["totals"]["pending"] == 0:
            self.post("log", text="İşlenecek sayfa yok.")
            self.post("idle", empty=True)  # "Kuyruğu işle" disabled itself; enable it for the next queue.
            return
        self.stopping.clear()
        self.post("running", total=overview["totals"]["pending"])
        try:
            worker.drain(self.api, self.stopping, self.report, worker.queue_titles(overview))
        finally:
            self.post("idle", stopped=self.stopping.is_set())
            try:
                self.refresh()
            except Exception:  # The next refresh reports the problem.
                pass
    def run(self):
        while not self.closing.is_set():
            try:
                command, payload = self.commands.get(timeout=1)
            except queue.Empty:
                command, payload = "tick", None
            try:
                if command == "close":
                    break
                if command == "refresh":
                    self.refresh()
                elif command == "start":
                    self.process()
                elif command == "retry":
                    retried = self.ensure_api().retry_failed()
                    self.post("log", text=f"{retried} hatalı iş yeniden kuyruğa alındı.")
                    self.refresh()
                elif command == "watch":
                    self.watch_minutes = payload
                    self.last_check = 0.0
                elif command == "tick" and self.watch_minutes:
                    if time.monotonic() - self.last_check >= self.watch_minutes * 60:
                        if self.refresh()["totals"]["pending"] > 0:
                            self.process()
            except Exception as error:
                self.post("error", text=self.redact(str(error)) or error.__class__.__name__)
                if isinstance(error, worker.ApiError):
                    self.disconnect()
                self.last_check = time.monotonic()
        self.disconnect()
        self.post("closed")


class App:
    def __init__(self, root, session, env_file):
        self.root = root
        self.session = session
        self.env_file = env_file
        self.running = False
        self.closing = False
        self.done = 0
        self.total = 0
        self.timings = []
        self.stage = None
        root.title("Reader OCR — Bilgisayar işçisi")
        root.geometry("820x600")
        root.minsize(640, 480)

        top = ttk.Frame(root, padding=(14, 12, 14, 4))
        top.pack(fill="x")
        self.connection = ttk.Label(top, text="Bağlantı: henüz bağlanılmadı")
        self.connection.pack(side="left")
        ttk.Button(top, text="Ayar dosyası", command=self.open_settings).pack(side="right", padx=(8, 0))
        ttk.Button(top, text="Kuyruğu yenile", command=lambda: self.command("refresh")).pack(side="right")

        self.status = ttk.Label(root, text="Hazır", padding=(14, 4), font=("Segoe UI", 11, "bold"))
        self.status.pack(fill="x")

        table = ttk.Frame(root, padding=(14, 4))
        table.pack(fill="both", expand=True)
        columns = ("pending", "processing", "completed", "failed")
        self.tree = ttk.Treeview(table, columns=columns, show="tree headings", height=7)
        self.tree.heading("#0", text="Kitap (bilgisayar modu, sayfa sayıları)")
        self.tree.column("#0", width=360, stretch=True)
        for column, label in zip(columns, ("Bekliyor", "İşleniyor", "Tamamlandı", "Hatalı")):
            self.tree.heading(column, text=label)
            self.tree.column(column, width=95, anchor="center", stretch=False)
        scroll = ttk.Scrollbar(table, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=scroll.set)
        self.tree.pack(side="left", fill="both", expand=True)
        scroll.pack(side="right", fill="y")
        self.totals = ttk.Label(root, text="", padding=(14, 2))
        self.totals.pack(fill="x")

        buttons = ttk.Frame(root, padding=(14, 6))
        buttons.pack(fill="x")
        self.start_button = ttk.Button(buttons, text="▶  Kuyruğu işle", command=self.start)
        self.start_button.pack(side="left")
        self.stop_button = ttk.Button(buttons, text="■  Durdur", command=self.stop, state="disabled")
        self.stop_button.pack(side="left", padx=8)
        self.retry_button = ttk.Button(buttons, text="Hatalıları yeniden dene", command=lambda: self.command("retry"))
        self.retry_button.pack(side="left")
        self.watch = tk.BooleanVar(value=False)
        ttk.Checkbutton(buttons, text=f"İş geldikçe otomatik işle ({WATCH_MINUTES} dakikada bir bak)",
                        variable=self.watch, command=self.toggle_watch).pack(side="right")

        progress = ttk.Frame(root, padding=(14, 4))
        progress.pack(fill="x")
        self.bar = ttk.Progressbar(progress, mode="determinate", maximum=1)
        self.bar.pack(fill="x")
        self.progress_text = ttk.Label(progress, text="")
        self.progress_text.pack(fill="x", pady=(4, 0))

        log_frame = ttk.Frame(root, padding=(14, 4, 14, 12))
        log_frame.pack(fill="both", expand=True)
        self.log = tk.Text(log_frame, height=9, wrap="word", state="disabled", font=("Consolas", 9))
        log_scroll = ttk.Scrollbar(log_frame, orient="vertical", command=self.log.yview)
        self.log.configure(yscrollcommand=log_scroll.set)
        self.log.pack(side="left", fill="both", expand=True)
        log_scroll.pack(side="right", fill="y")
        self.gpu = ttk.Label(root, text="Modeller yalnız bir iş çalışırken GPU'ya yüklenir; iş bitince bırakılır.", padding=(14, 0, 14, 10))
        self.gpu.pack(fill="x")

        root.protocol("WM_DELETE_WINDOW", self.close)
        root.after(POLL_MS, self.poll)

    # --- Commands to the session ---
    def command(self, name, payload=None):
        if name in ("refresh", "start", "retry") and self.env_file.exists():
            load_dotenv(self.env_file, override=False)
        if not self.session.thread.is_alive() and not self.closing:
            try:
                self.session.thread.start()
            except RuntimeError:
                pass
        self.session.commands.put((name, payload))

    def start(self):
        self.start_button.configure(state="disabled")
        self.status.configure(text="Kuyruk okunuyor…")
        self.command("start")

    def stop(self):
        self.session.stopping.set()
        self.stop_button.configure(state="disabled")
        self.status.configure(text="Durduruluyor: çalışan iş kuyruğa geri bırakılıyor…")

    def toggle_watch(self):
        minutes = WATCH_MINUTES if self.watch.get() else None
        self.command("watch", minutes)
        self.append("Otomatik izleme " + (f"açık: kuyruğa {minutes} dakikada bir bakılır." if minutes else "kapalı."))

    def open_settings(self):
        if not self.env_file.exists():
            example = HERE / ".env.example"
            if not example.exists() or not messagebox.askyesno(
                    "Ayar dosyası yok", f"{self.env_file.name} bulunamadı. Örnekten oluşturulup açılsın mı?"):
                return
            shutil.copyfile(example, self.env_file)
        if hasattr(os, "startfile"):
            os.startfile(self.env_file)  # noqa: S606  Opens the user's own settings file in their editor.
        else:
            messagebox.showinfo("Ayar dosyası", str(self.env_file))
        self.append("Ayarları değiştirdikten sonra pencereyi kapatıp yeniden açın.")

    def close(self):
        if self.closing:
            return
        if self.running and not messagebox.askyesno(
                "Reader OCR", "Kuyruk işleniyor. Çalışan iş kuyruğa geri bırakılıp pencere kapatılsın mı?"):
            return
        self.closing = True
        self.session.stopping.set()
        self.session.closing.set()
        self.command("close")
        self.status.configure(text="Kapatılıyor…" + (" Çalışan iş bırakılıyor." if self.running else ""))
        if not self.running:
            # An idle session ends at once; a network call in progress cannot keep the window open.
            self.root.after(3000, self.force_close)

    def force_close(self):
        self.session.disconnect()
        self.root.destroy()

    # --- Events from the session ---
    def append(self, text):
        self.log.configure(state="normal")
        self.log.insert("end", time.strftime("%H:%M:%S  ") + text + "\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def show_queue(self, overview):
        self.tree.delete(*self.tree.get_children())
        books = sorted(overview["books"], key=lambda book: (-(book["counts"]["pending"] + book["counts"]["processing"]),
                                                              -book["counts"]["failed"], book.get("title") or ""))
        for book in books:
            counts = book["counts"]
            item = self.tree.insert("", "end", text=book.get("title") or book["bookId"],
                                    values=(counts["pending"], counts["processing"], counts["completed"], counts["failed"]))
            for failure in book.get("failed", [])[:20]:
                self.tree.insert(item, "end", text=f"  Sayfa {worker.page_ranges(failure['pages'])}: {failure['error'][:120]}", values=("", "", "", "✕"))
        totals = overview["totals"]
        self.totals.configure(text=f"Toplam: {totals['pending']} bekliyor · {totals['processing']} işleniyor · "
                                   f"{totals['completed']} tamamlandı · {totals['failed']} hatalı")
        self.retry_button.configure(state="normal" if totals["failed"] else "disabled")
        if not self.running:
            self.status.configure(text=f"{totals['pending']} sayfanın metni bu bilgisayarı bekliyor." if totals["pending"]
                                  else "Bu bilgisayarı bekleyen sayfa yok.")

    def show_progress(self):
        self.bar.configure(maximum=max(1, self.total), value=min(self.done, self.total))
        text = f"{self.done} / {self.total} sayfa"
        if self.stage:
            text += f" · şu an: {self.stage}"
        if self.timings:
            average = sum(self.timings) / len(self.timings)
            remaining = max(0, self.total - self.done) * average
            text += f" · sayfa başına ortalama {average:.1f} sn · kalan yaklaşık {remaining / 60:.1f} dk"
        self.progress_text.configure(text=text)

    def handle(self, kind, data):
        if kind == "connected":
            self.connection.configure(text="Bağlantı: " + data["via"])
        elif kind == "queue":
            self.show_queue(data["queue"])
        elif kind == "state":
            self.status.configure(text=data["text"])
        elif kind == "log":
            self.append(data["text"])
        elif kind == "running":
            self.running = True
            self.done, self.total, self.timings, self.stage = 0, data["total"], [], None
            self.start_button.configure(state="disabled")
            self.stop_button.configure(state="normal")
            self.show_progress()
        elif kind == "idle":
            self.running = False
            self.start_button.configure(state="normal")
            self.stop_button.configure(state="disabled")
            if not data.get("empty"):
                self.status.configure(text="Durduruldu." if data.get("stopped") else "Tamamlandı.")
        elif kind == "error":
            self.append("Hata: " + data["text"])
            self.status.configure(text="Hata: " + data["text"][:160])
            self.start_button.configure(state="normal" if not self.running else "disabled")
        elif kind == "event":
            event, details = data["event"], data["data"]
            message = worker.describe_event(event, details)
            if event == "progress":
                # The running job's stage, under the bar: the status line is cut off at a long book title,
                # and the bar only moves when a whole job ends.
                self.stage = (message or "").strip() or None
                self.show_progress()
                return
            self.stage = None
            if message:
                self.append(message)
            if event == "claimed":
                self.status.configure(text=message)
            elif event in ("completed", "failed"):
                pages = len(details["job"]["pages"])
                self.done += pages
                if event == "completed":
                    self.timings.append(details["elapsed_ms"] / 1000 / pages)
                self.show_progress()
        elif kind == "closed":
            self.root.destroy()

    def poll(self):
        try:
            while True:
                kind, data = self.session.events.get_nowait()
                self.handle(kind, data)
                if kind == "closed":
                    return
        except queue.Empty:
            pass
        self.root.after(POLL_MS, self.poll)


def main():
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=HERE / ".env")
    parser.add_argument("--watch", action="store_true", help="Start with automatic queue watching on.")
    args = parser.parse_args()
    load_dotenv(args.env_file, override=False)
    if sys.platform == "win32":
        try:
            import ctypes
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:  # Older Windows: the window is only less sharp.
            pass
    root = tk.Tk()
    events = queue.Queue()
    session = Session(events)
    app = App(root, session, args.env_file)
    if not args.env_file.exists():
        app.append(f"{args.env_file} bulunamadı. “Ayar dosyası” düğmesiyle örnekten oluşturup VPS ve WORKER_SECRET bilgilerini girin.")
        session.thread.start()
    else:
        session.thread.start()
        app.command("refresh")
        if args.watch:
            app.watch.set(True)
            app.toggle_watch()
    root.mainloop()
    session.closing.set()
    session.disconnect()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
