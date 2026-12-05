import hashlib
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import textwrap
import unicodedata
from collections import Counter
from difflib import SequenceMatcher

import requests

VOICES = ("soprano", "contralto", "tenor")
AUDIENCE = "harmomus-kit-preparation"
SAMPLE_RATE = 16000
HOP_SIZE = 256
NOTES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MAX_MIDI = {"soprano": 77, "contralto": 76, "tenor": 69}


class Bridge:
    def __init__(self):
        self.origin = os.environ["HARMOMUS_PREPARATION_URL"].rstrip("/")
        self.lease = None

    def request(self, method, path, **kwargs):
        # A kit can take longer to prepare than a GitHub OIDC token lasts.
        token = requests.get(
            os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"],
            params={"audience": AUDIENCE},
            headers={"Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]},
            timeout=15,
        )
        token.raise_for_status()
        headers = {"Authorization": "Bearer " + token.json()["value"]}
        if self.lease:
            headers["X-Preparation-Lease"] = self.lease
        response = requests.request(method, self.origin + "/v1/" + path, headers=headers, timeout=30, **kwargs)
        response.raise_for_status()
        return response

    def sources(self, job, directory):
        manifest = self.request("GET", "source/manifest").json()
        if manifest["version"] != 2 or manifest["slug"] != job["slug"]:
            raise ValueError("receipt mismatch")
        entries = {item["voice"]: item for item in manifest["files"]}
        tracks = {}
        for voice in (*VOICES, "todos"):
            item = entries[voice]
            with self.request("GET", "source/" + voice, stream=True) as response:
                audio = bytearray()
                for part in response.iter_content(65536):
                    audio.extend(part)
                    if len(audio) > min(item["bytes"], 8 * 1024 * 1024):
                        raise ValueError("source too large")
            if len(audio) != item["bytes"] or hashlib.sha256(audio).hexdigest() != item["sha256"]:
                raise ValueError("source checksum mismatch")
            tracks[voice] = directory / (voice + ".mp3")
            tracks[voice].write_bytes(audio)
        return manifest, tracks


def normalize(text):
    decomposed = unicodedata.normalize("NFKD", text or "")
    return " ".join(re.findall(r"[a-z0-9]+", decomposed.casefold().encode("ascii", "ignore").decode()))


def load_audio(path):
    import av
    import numpy as np

    frames = []
    samples = 0
    with av.open(str(path)) as source:
        resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
        for frame in source.decode(audio=0):
            for converted in resampler.resample(frame):
                samples += converted.samples
                if samples > SAMPLE_RATE * 600:
                    raise ValueError("recording exceeds ten minutes")
                frames.append(converted.to_ndarray().reshape(-1))
        frames.extend(converted.to_ndarray().reshape(-1) for converted in resampler.resample(None))
    if not frames:
        raise ValueError("empty recording")
    return np.concatenate(frames)


def vocal_range(audio, voice):
    import librosa
    import numpy as np

    f0, voiced, probability = librosa.pyin(
        audio, sr=SAMPLE_RATE, fmin=librosa.midi_to_hz(36), fmax=librosa.midi_to_hz(92),
        frame_length=2048, hop_length=HOP_SIZE, resolution=0.25,
    )
    valid = voiced & np.isfinite(f0) & (probability >= 0.70)
    if valid.sum() < 12:
        return None
    midi = np.full(len(f0), -1, dtype=int)
    midi[valid] = np.rint(librosa.hz_to_midi(f0[valid])).astype(int)
    starts = np.flatnonzero(np.r_[True, midi[1:] != midi[:-1]])
    stops = np.r_[starts[1:], len(midi)]
    sustained = [(int(midi[start]), start, stop) for start, stop in zip(starts, stops)
                 if midi[start] > 0 and stop - start >= math.ceil(0.08 * SAMPLE_RATE / HOP_SIZE)]
    if not sustained:
        return None
    top = max(note for note, _, _ in sustained)
    bottom = min(note for note, _, _ in sustained)
    confidence = np.concatenate([probability[start:stop] for _, start, stop in sustained])
    return {
        "voice": voice, "min": bottom, "max": top,
        "confidence": round(float(confidence.mean()), 4),
        "above_ceiling": top > MAX_MIDI[voice],
    }


def estimate_key(audio):
    import librosa
    import numpy as np

    if len(audio) < SAMPLE_RATE * 4 or float(np.max(np.abs(audio))) < 0.005:
        return None
    chroma = librosa.feature.chroma_stft(y=audio, sr=SAMPLE_RATE, n_fft=4096)
    profile = chroma.mean(axis=1)
    major = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
    minor = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
    if np.std(profile) < 0.00001:
        return None
    scores = sorted(((float(np.corrcoef(profile, np.roll(pattern, note))[0, 1]), note, mode)
                     for mode, pattern in (("major", major), ("minor", minor)) for note in range(12)), reverse=True)
    score, note, mode = scores[0]
    if score < 0.65 or score - scores[1][0] < 0.05:
        return None
    return {"tone": NOTES[note], "mode": mode, "correlation": round(score, 3)}


def transcript(audio):
    from faster_whisper import WhisperModel
    from huggingface_hub import snapshot_download

    model_path = snapshot_download(
        "Systran/faster-whisper-small",
        revision="536b0662742c02347bc0e980a01041f333bce120",
        allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt", "preprocessor_config.json"],
    )
    model = WhisperModel(model_path, device="cpu", compute_type="int8", cpu_threads=3)
    # A VAD tuned for spoken voice can discard sustained sung syllables.
    segments, _ = model.transcribe(audio, language="pt", beam_size=5, vad_filter=False,
                                   condition_on_previous_text=False, no_speech_threshold=0.85,
                                   log_prob_threshold=-1.5, word_timestamps=True)
    accepted = [segment for segment in segments
                if segment.text.strip() and segment.avg_logprob >= -1.2 and segment.no_speech_prob < 0.6]
    lines = [(segment.start, segment.end, segment.text.strip()) for segment in accepted]
    words = [(word.start, word.end, word.word.strip()) for segment in accepted for word in segment.words or []
             if normalize(word.word)]
    return lines, words


def repeated_word_section(words):
    # Match across ASR segment boundaries because the same refrain can be split differently.
    tokens = [normalize(word[2]) for word in words]
    phrases = {}
    best = None
    for second in range(len(tokens) - 4):
        seed = tuple(tokens[second:second + 5])
        if len(set(seed)) < 3:
            continue
        for first in phrases.setdefault(seed, []):
            if words[second][0] - words[first][0] < 8:
                continue
            size = 5
            while size < min(24, second - first, len(tokens) - second):
                if tokens[first + size] != tokens[second + size]:
                    break
                size += 1
            if best is None or size > best[0]:
                best = (size, first)
        phrases[seed].append(second)
    if best is None:
        return []
    size, first = best
    selected = words[first:first + size]
    phrase = " ".join(word[2] for word in selected)
    return [(selected[0][0], selected[-1][1], phrase)]


def repeated_section(lines):
    phrases = [normalize(line[2]) for line in lines]
    for first, phrase in enumerate(phrases):
        if len(phrase.split()) < 4:
            continue
        for second in range(first + 2, len(lines)):
            if SequenceMatcher(None, phrase, phrases[second]).ratio() < 0.86:
                continue
            size = 1
            while size < 6 and second + size < len(lines) and first + size < second:
                left = phrases[first + size]
                right = phrases[second + size]
                short, long = sorted((left, right), key=len)
                shares_phrase = len(short.split()) >= 4 and long.startswith(short + " ")
                if not shares_phrase and SequenceMatcher(None, left, right).ratio() < 0.78:
                    break
                size += 1
            if size >= 2:
                return lines[first:first + size]
    return []


def source_json(url, params):
    try:
        response = requests.get(url, params=params, timeout=8)
        response.raise_for_status()
        return response.json()
    except (requests.RequestException, ValueError):
        return None


def verified_artist(title, artist, lines):
    if artist and artist.strip():
        return artist.strip()
    words = normalize(" ".join(line[2] for line in lines)).split()
    source = Counter(zip(words, words[1:]))
    if len(source) < 8:
        return None
    candidates = source_json("https://lrclib.net/api/search", {"track_name": title})
    scores = {}
    for candidate in candidates if isinstance(candidates, list) else []:
        name = candidate.get("artistName")
        if not name or normalize(candidate.get("trackName")) != normalize(title):
            continue
        text = normalize(candidate.get("plainLyrics")).split()
        overlap = sum((source & Counter(zip(text, text[1:]))).values()) / sum(source.values())
        previous = scores.get(normalize(name))
        if not previous or overlap > previous[0]:
            scores[normalize(name)] = (overlap, name)
    best = sorted(scores.values(), reverse=True)
    if best and best[0][0] >= 0.58 and (len(best) == 1 or best[0][0] - best[1][0] >= 0.18):
        return best[0][1]
    return None


def release_title(title):
    return normalize(re.sub(r"\s*\((?:ao vivo|acústico|live)\)\s*$", "", title or "", flags=re.IGNORECASE))


def official_cover(title, artist):
    if not artist:
        return None
    data = source_json("https://itunes.apple.com/search", {
        "term": title + " " + artist, "country": "BR", "entity": "song", "limit": 20,
    })
    for item in (data or {}).get("results", []):
        if release_title(item.get("trackName")) == release_title(title) and normalize(item.get("artistName")) == normalize(artist):
            url = item.get("artworkUrl100", "")
            if re.match(r"^https://is\d+-ssl\.mzstatic\.com/", url):
                return url.replace("100x100", "600x600")
    return None


def generated_cover(title, destination):
    from PIL import Image, ImageDraw, ImageFont

    image = Image.new("RGB", (640, 640), "#191d2a")
    draw = ImageDraw.Draw(image)

    def font(name, size):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            return ImageFont.load_default(size=size)

    draw.rounded_rectangle((32, 32, 608, 608), radius=34, outline="#d6ad64", width=3)
    draw.ellipse((265, 106, 375, 216), fill="#d6ad64")
    draw.text((320, 160), "♫", anchor="mm", font=font("DejaVuSans.ttf", 58), fill="#191d2a")
    title = "\n".join(textwrap.wrap(title, width=21)[:5])
    draw.multiline_text((320, 364), title, anchor="mm", align="center", spacing=12,
                        font=font("DejaVuSans-Bold.ttf", 40), fill="#ffffff")
    draw.text((320, 550), "HARMOMUS  ·  KIT VOCAL", anchor="mm",
              font=font("DejaVuSans.ttf", 20), fill="#d6ad64")
    image.save(destination, optimize=True)


def prepare(manifest, tracks, job, directory, publish_cover):
    samples = {voice: load_audio(path) for voice, path in tracks.items()}
    ranges = [result for voice in VOICES if (result := vocal_range(samples[voice], voice))]
    lines, words = transcript(samples["soprano"])
    section = repeated_section(lines) or repeated_word_section(words)
    if not section:
        alternate_lines, alternate_words = transcript(samples["contralto"])
        section = repeated_section(alternate_lines) or repeated_word_section(alternate_words)
        lines = lines or alternate_lines
    if not lines:
        lines, words = transcript(samples["todos"])
        section = repeated_section(lines) or repeated_word_section(words)
    lyrics = "\n".join(line[2] for line in section or lines)
    artist = verified_artist(job["name"], job["artist"], lines)
    cover = official_cover(job["name"], artist)
    cover_source = "official" if cover else "generated"
    if not cover:
        path = directory / "cover.png"
        generated_cover(job["name"], path)
        cover = publish_cover(path)
    duration = len(samples["todos"]) // SAMPLE_RATE
    if duration < 1:
        raise ValueError("empty preview")
    start = min(max(0, round((section or words or lines or [(0,)])[0][0])), max(0, duration - 15))
    key = estimate_key(samples["todos"])
    key_relation = None
    if key and job["original_tone"] in NOTES:
        distance = (NOTES.index(job["original_tone"]) - NOTES.index(key["tone"])) % 12
        key_relation = ("same_tonic" if distance == 0 else
                        "relative_major" if key["mode"] == "minor" and distance == 3 else "different")
    return {
        "ranges": ranges, "artist": artist, "lyrics": lyrics, "cover": cover, "cover_source": cover_source,
        "preview_start": start, "preview_duration": min(15, duration - start),
        "receipt_tone": manifest["tone"], "detected_key": key,
        "lyric_source": "repeated_section" if section else ("transcription" if lyrics else None),
        "checks": {
            "artist_resolved": bool(artist), "voices_measured": len(ranges),
            "tone_agrees": key_relation in ("same_tonic", "relative_major"), "tone_relation": key_relation,
        },
    }


def main():
    bridge = Bridge()
    job = bridge.request("POST", "claim").json()
    if not job:
        print("No private drafts waiting for preparation.")
        return
    bridge.lease = job["lease"]
    stage = "dependencies"
    try:
        subprocess.run(
            [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--quiet",
             "-r", str(Path(__file__).with_name("requirements.txt"))],
            check=True, timeout=180,
        )
        with tempfile.TemporaryDirectory(prefix="harmomus-") as temporary:
            directory = Path(temporary)
            stage = "source_validation"
            manifest, tracks = bridge.sources(job, directory)
            stage = "audio_and_metadata"
            result = prepare(manifest, tracks, job, directory, lambda path:
                             bridge.request("PUT", "cover", data=path.read_bytes()).json()["url"])
            stage = "persist_results"
            bridge.request("POST", "finish", json=result)
            print("Private draft prepared for review.")
    except Exception as error:
        print(f"Preparation failed in {stage} ({type(error).__name__}).")
        if isinstance(error, requests.HTTPError):
            print(f"Bridge or dependency HTTP status: {error.response.status_code}.")
        try:
            bridge.request("POST", "retry")
        except requests.RequestException:
            print("Lease will expire without publishing the kit.")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
