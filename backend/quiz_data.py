"""
backend/quiz_data.py

What it does:
  Holds the visitor quiz: a pool of multiple-choice questions (4 options each)
  about how the scanner works, and a nickname-only leaderboard saved to
  scans/quiz_leaderboard.json.

  Each round serves a random set of questions from the pool (8 by default,
  set by kiosk.quiz_question_count). The phone sends back the question ids it
  was given, so scoring always matches what the visitor actually saw.
  A timed-out question is sent as -1 and counts as wrong.

  Winning (full marks, or the top score this hour) earns the right to ORDER a
  3D print of your scan. Prints are still paid for; the quiz decides who gets a
  place in the print queue, because the printer can only make a few per day.
  The JSON field is still called "free_print_winner" so older screens keep
  working; it now means "may order a print".

How to run:
  Imported by backend/server.py. Print the pool with:
    python -m backend.quiz_data
"""

from __future__ import annotations

import json
import random
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

QUIZ_QUESTIONS: List[Dict[str, Any]] = [
    {
        "id": 1,
        "question": "The bottom camera looks up through the turntable. What makes that possible?",
        "options": [
            "The turntable is made of clear acrylic",
            "The camera has an X-ray filter",
            "The object is lifted off the plate",
            "The AI guesses what the base looks like",
        ],
        "answer_index": 0,
        "explanation": "A solid plate would hide the base. Clear acrylic lets the bottom camera see it directly.",
    },
    {
        "id": 2,
        "question": "How does the scanner turn a laser line in a photo into a 3D point?",
        "options": [
            "It measures how bright the red line is",
            "It finds where the camera's view ray meets the known laser plane",
            "It times how long the light takes to bounce back",
            "It compares the photo with one from the internet",
        ],
        "answer_index": 1,
        "explanation": "This is triangulation: each pixel gives a ray from the camera, and where it hits the calibrated laser plane is the 3D point.",
    },
    {
        "id": 3,
        "question": "Why are the laser photos taken with the lights off?",
        "options": [
            "To save electricity",
            "So the thin red line stands out clearly from everything else",
            "Because the cameras only work in the dark",
            "To stop the turntable from overheating",
        ],
        "answer_index": 1,
        "explanation": "In the dark, the laser line is the brightest thing in the photo, so it can be found accurately.",
    },
    {
        "id": 4,
        "question": "An AI model builds a complete mug from photos. What can it NOT be trusted to get right on its own?",
        "options": [
            "The colour of the mug",
            "Whether it has a handle",
            "Its real size in millimetres",
            "Which way up it is",
        ],
        "answer_index": 2,
        "explanation": "Photos alone don't tell you scale. The laser measurements set the true size.",
    },
    {
        "id": 5,
        "question": "Only one laser is switched on at a time. Why?",
        "options": [
            "The power supply can only run one",
            "So each camera sees only its own laser line, not the others",
            "Three lasers would melt the acrylic",
            "It makes the scan look more dramatic",
        ],
        "answer_index": 1,
        "explanation": "If two lines were visible at once, a camera couldn't tell which laser plane a point belongs to.",
    },
    {
        "id": 6,
        "question": "What is calibration for?",
        "options": [
            "Cleaning the camera lenses",
            "Measuring each camera's lens and exactly where its laser plane is",
            "Charging the batteries",
            "Choosing the colour of the dots",
        ],
        "answer_index": 1,
        "explanation": "The maths only gives real millimetres if the lens distortion and laser plane position are known precisely.",
    },
    {
        "id": 7,
        "question": "Why does the scanner use a checkerboard for calibration?",
        "options": [
            "Its corners are easy to find exactly and their spacing is known",
            "It looks good on camera",
            "Black and white uses less ink",
            "The AI was trained on chess",
        ],
        "answer_index": 0,
        "explanation": "Sharp corners at a known spacing let the software work out the camera's exact geometry.",
    },
    {
        "id": 8,
        "question": "The plate turns 2° between laser photos. About how many steps make one full turn?",
        "options": ["90", "120", "180", "360"],
        "answer_index": 2,
        "explanation": "360° ÷ 2° = 180 steps for one full rotation.",
    },
    {
        "id": 9,
        "question": "The laser also reflects off the clear plate, creating fake points under the object. How are they removed?",
        "options": [
            "By painting the plate black",
            "By deleting every point below the plate's top surface",
            "By asking the visitor to tap them",
            "They are left in on purpose",
        ],
        "answer_index": 1,
        "explanation": "Real points can't be below the plate, so anything under its top surface is cropped out.",
    },
    {
        "id": 10,
        "question": "What is a point cloud?",
        "options": [
            "A weather forecast map",
            "Thousands of measured 3D dots on an object's surface",
            "A photo with a blur filter",
            "A type of 3D printer filament",
        ],
        "answer_index": 1,
        "explanation": "Each dot is one measured spot on the surface. Together they show the object's shape.",
    },
    {
        "id": 11,
        "question": "What turns a point cloud into a solid model you can 3D print?",
        "options": [
            "Joining the dots into tiny triangles (a mesh)",
            "Taking a screenshot",
            "Making the dots bigger",
            "Printing the dots one by one",
        ],
        "answer_index": 0,
        "explanation": "A mesh connects the points into a closed surface of triangles, which a 3D printer can slice.",
    },
    {
        "id": 12,
        "question": "Why does the scanner have three cameras at different heights?",
        "options": [
            "To scan three objects at once",
            "So the top, the sides and the base are all seen",
            "In case two of them break",
            "To make the scan three times faster",
        ],
        "answer_index": 1,
        "explanation": "One side camera misses the top and the base. Cameras above, level and below cover them.",
    },
    {
        "id": 13,
        "question": "A scanned 50 mm cube comes out as 51 mm. What is the error as a percentage?",
        "options": ["0.5%", "1%", "2%", "5%"],
        "answer_index": 2,
        "explanation": "1 mm out of 50 mm is 1 ÷ 50 = 0.02, which is 2%.",
    },
    {
        "id": 14,
        "question": "Why are the lasers kept inside a dark box?",
        "options": [
            "So no beam can reach anyone's eyes, and room light doesn't spoil the photos",
            "To keep the object warm",
            "Because lasers only work in boxes",
            "To hide how it works",
        ],
        "answer_index": 0,
        "explanation": "The box keeps the Class 3R lasers away from eyes and blocks stray light that would confuse the cameras.",
    },
    {
        "id": 15,
        "question": "What does 'open-weight' mean for an AI model?",
        "options": [
            "It is very light to carry",
            "Its trained files are published for anyone to download and run",
            "It only works with heavy objects",
            "It needs no electricity",
        ],
        "answer_index": 1,
        "explanation": "Open-weight models can be downloaded and used for free, which is why this project can use them.",
    },
    {
        "id": 16,
        "question": "The AI shape and the laser points don't match well. What does the scanner do?",
        "options": [
            "Shows the AI shape anyway",
            "Falls back to the laser-only model, which is measured",
            "Deletes the scan",
            "Asks the visitor to draw the missing parts",
        ],
        "answer_index": 1,
        "explanation": "A quality check rejects poor AI fits, so the screen shows the trustworthy laser model instead.",
    },
    {
        "id": 17,
        "question": "Which part could the laser NOT measure well on a mug?",
        "options": [
            "The outside wall",
            "The rim at the top",
            "Deep inside, where the laser and camera can't both reach",
            "The base, seen through the plate",
        ],
        "answer_index": 2,
        "explanation": "A point needs the laser and the camera to see the same spot. Deep inside a mug, that's hard, so AI helps fill it in.",
    },
    {
        "id": 18,
        "question": "Why does the scanner pick only 8–16 photos to send to the cloud AI?",
        "options": [
            "The AI only understands small numbers",
            "To stay within free cloud limits and upload quickly",
            "Because the other photos are blurry",
            "To keep the rest secret",
        ],
        "answer_index": 1,
        "explanation": "A few well-chosen photos are enough for the AI and keep the job inside the free tier.",
    },
    {
        "id": 19,
        "question": "What does the stepper motor do?",
        "options": [
            "Turns the plate by small, exact angles",
            "Moves the cameras up and down",
            "Switches the lasers on and off",
            "Cools the laptop",
        ],
        "answer_index": 0,
        "explanation": "A stepper moves in precise steps, so the software always knows the plate's angle.",
    },
    {
        "id": 20,
        "question": "Laser light at 650 nm is which colour?",
        "options": ["Blue", "Green", "Red", "Invisible infrared"],
        "answer_index": 2,
        "explanation": "650 nm is red light, which is why the laser lines in the photos are red.",
    },
]

_BY_ID: Dict[int, Dict[str, Any]] = {int(q["id"]): q for q in QUIZ_QUESTIONS}


class QuizStore:
    """Nickname-only leaderboard plus random question rounds."""

    def __init__(
        self,
        storage_path: Path,
        win_score: Optional[int] = None,
        question_count: int = 8,
        seconds_per_question: int = 20,
    ):
        self.storage_path = storage_path
        self.question_count = max(1, min(int(question_count), len(QUIZ_QUESTIONS)))
        # Full marks by default; a lower win_score can be set in config if wanted.
        self.win_score = int(win_score) if win_score else self.question_count
        self.seconds_per_question = int(seconds_per_question)
        self._lock = threading.Lock()
        self._entries: List[Dict[str, Any]] = []
        self._load()

    def _load(self) -> None:
        if self.storage_path.exists():
            try:
                with self.storage_path.open("r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, list):
                    self._entries = data
            except Exception:
                self._entries = []

    def _save(self) -> None:
        self.storage_path.parent.mkdir(parents=True, exist_ok=True)
        with self.storage_path.open("w", encoding="utf-8") as f:
            json.dump(self._entries, f, indent=2)

    def public_questions(self) -> Dict[str, Any]:
        """A random round, without answer keys."""
        picked = random.sample(QUIZ_QUESTIONS, self.question_count)
        return {
            "questions": [{"id": q["id"], "question": q["question"], "options": q["options"]} for q in picked],
            "seconds_per_question": self.seconds_per_question,
            "win_score": self.win_score,
        }

    def submit(self, nickname: str, answers: List[int], question_ids: Optional[List[int]] = None) -> Dict[str, Any]:
        clean_name = "".join(ch for ch in nickname.strip() if ch.isalnum() or ch in " _-")[:20].strip()
        if not clean_name:
            clean_name = "Guest"

        if question_ids:
            asked = [_BY_ID[int(i)] for i in question_ids if int(i) in _BY_ID][: self.question_count]
        else:
            asked = QUIZ_QUESTIONS[: self.question_count]

        score = 0
        feedback: List[Dict[str, Any]] = []
        for idx, q in enumerate(asked):
            chosen = int(answers[idx]) if idx < len(answers) and answers[idx] is not None else -1
            correct = int(q["answer_index"])
            is_right = chosen == correct
            if is_right:
                score += 1
            feedback.append(
                {
                    "id": q["id"],
                    "question": q["question"],
                    "correct": is_right,
                    "timed_out": chosen < 0,
                    "correct_index": correct,
                    "correct_text": q["options"][correct],
                    "explanation": q["explanation"],
                }
            )

        total = len(asked)
        now = datetime.now()
        entry = {
            "nickname": clean_name,
            "score": score,
            "total": total,
            "timestamp": now.isoformat(timespec="seconds"),
            "hour_bucket": now.strftime("%Y-%m-%d %H:00"),
            "full_marks": total > 0 and score >= min(self.win_score, total),
        }

        with self._lock:
            self._entries.append(entry)
            self._save()
            board = self.get_leaderboard_unlocked()

        is_hourly_top = any(
            row["nickname"] == clean_name and row["timestamp"] == entry["timestamp"] and row["free_print_winner"]
            for row in board
        )

        return {
            "nickname": clean_name,
            "score": score,
            "total": total,
            "full_marks": entry["full_marks"],
            "free_print_winner": bool(entry["full_marks"] or is_hourly_top),  # = may order a print
            "feedback": feedback,
            "leaderboard": board,
        }

    def get_leaderboard(self) -> List[Dict[str, Any]]:
        with self._lock:
            return self.get_leaderboard_unlocked()

    def get_leaderboard_unlocked(self) -> List[Dict[str, Any]]:
        current_hour = datetime.now().strftime("%Y-%m-%d %H:00")
        hour_entries = [e for e in self._entries if e.get("hour_bucket") == current_hour]
        max_hour_score = max((int(e["score"]) for e in hour_entries), default=-1)

        enriched: List[Dict[str, Any]] = []
        for e in self._entries:
            is_top_this_hour = (
                e.get("hour_bucket") == current_hour and int(e["score"]) == max_hour_score and max_hour_score > 0
            )
            enriched.append(
                {
                    "nickname": e["nickname"],
                    "score": int(e["score"]),
                    "total": int(e["total"]),
                    "timestamp": e["timestamp"],
                    "hour_bucket": e.get("hour_bucket", ""),
                    "free_print_winner": bool(e.get("full_marks") or is_top_this_hour),
                }
            )

        enriched.sort(key=lambda r: (r["score"] / max(r["total"], 1), r["timestamp"]), reverse=True)
        return enriched[:15]


if __name__ == "__main__":
    print(json.dumps(QUIZ_QUESTIONS, indent=2, ensure_ascii=False))
