---- MODULE RestartResend ----
\* A message the running session already took, when a deploy kills the job (2026-12-03: answered twice).
\* Two things can recover it after the restart:
\*   the server: resumeAfterRedeploy continues the session (it holds the message) when its checks pass
\*   the bar: on the 'interrupted' frame it re-sends the turns it never saw answered (finishError's `lost`)
\* Flag: the frame says resumed:true for a job the server continues, and the bar then re-sends nothing.
\* Wait: GET /jobs/:id/stream answers only once the resume decision is made (resumedJobIds()).
EXTENDS Naturals
CONSTANTS Flag, Wait

VARIABLES decided, frame, resent
vars == <<decided, frame, resent>>

Init == decided = "pending" /\ frame = "none" /\ resent = 0

Decide == /\ decided = "pending" /\ decided' \in {"resume", "skip"}
          /\ UNCHANGED <<frame, resent>>

Attach == /\ frame = "none" /\ (Wait => decided # "pending")
          /\ frame' = IF Flag /\ decided = "resume" THEN "resumed" ELSE "interrupted"
          /\ UNCHANGED <<decided, resent>>

Resend == /\ frame = "interrupted" /\ resent = 0 /\ resent' = 1
          /\ UNCHANGED <<decided, frame>>

Next == Decide \/ Attach \/ Resend
Spec == Init /\ [][Next]_vars

Handled == (IF decided = "resume" THEN 1 ELSE 0) + resent
Settled == decided # "pending" /\ frame # "none" /\ (frame = "interrupted" => resent = 1)

AtMostOnce == Handled <= 1
NoLoss == Settled => Handled >= 1
====
