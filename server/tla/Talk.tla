---- MODULE Talk ----
\* A site's agent messages another site directly and gets the reply later (spec 45; server/src/talk.ts, agent-keyboard-cloud src/mcp.mjs).
\* A may not manage sites, B may; or the other way round for the reply. One message, one reply, either server may restart at any step.
\* Save (shipped): B writes the message down before starting its turn, and A the reply before confirming it. Without it: a restart loses it.
\* Dedup (shipped): a repeat (the answer got lost) is confirmed but not acted on again. Without it: it's done twice.
\* Hold (shipped): the cloud's hold exists before the turn does. Without it: the turn can use the manage tools first.
EXTENDS Naturals
CONSTANTS Save, Dedup, Hold
VARIABLES msg, b, bdisk, bturns, holdB, rep, a, adisk, aturns, holdA, crashes, bad
vars == <<msg, b, bdisk, bturns, holdB, rep, a, adisk, aturns, holdA, crashes, bad>>
\* msg / rep: "no" | "sending" (retried until confirmed) | "ok".  b / a: none | turn | done.  *disk: what survives a restart.
Init == /\ msg = "no" /\ b = "none" /\ bdisk = "none" /\ bturns = 0 /\ holdB = FALSE
        /\ rep = "no" /\ a = "none" /\ adisk = "none" /\ aturns = 0 /\ holdA = FALSE /\ crashes = 0 /\ bad = FALSE

\* The cloud writes B's hold, then gives A the pass.
Pass == msg = "no" /\ msg' = "sending" /\ holdB' = Hold /\ UNCHANGED <<b, bdisk, bturns, rep, a, adisk, aturns, holdA, crashes, bad>>
\* B gets it; the confirmation may be lost, so A may send it again.
RecvB == /\ msg = "sending" /\ \E lost \in BOOLEAN : msg' = IF lost THEN "sending" ELSE "ok"
         /\ IF Dedup /\ b # "none" THEN UNCHANGED <<b, bdisk, bturns>>
            ELSE b' = "turn" /\ bturns' = bturns + (IF b = "none" THEN 1 ELSE 2) /\ bdisk' = IF Save THEN "turn" ELSE bdisk
         /\ UNCHANGED <<holdB, rep, a, adisk, aturns, holdA, crashes, bad>>
\* The turn ends, or B finds after a restart that it was cut off: either way that's the reply.
EndB == b = "turn" /\ b' = "done" /\ bdisk' = "done" /\ rep' = "sending" /\ UNCHANGED <<msg, bturns, holdB, a, adisk, aturns, holdA, crashes, bad>>
\* A gets the reply and writes it down before confirming.
RecvA == /\ rep = "sending" /\ \E lost \in BOOLEAN : rep' = IF lost THEN "sending" ELSE "ok"
         /\ IF Dedup /\ a # "none" THEN UNCHANGED <<a, adisk>> ELSE a' = "got" /\ adisk' = IF Save THEN "got" ELSE adisk
         /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, aturns, holdA, crashes, bad>>
\* A asks the cloud for its own hold, then starts the turn.
HoldA == a = "got" /\ Hold /\ ~holdA /\ holdA' = TRUE /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, a, adisk, aturns, crashes, bad>>
TurnA == /\ a = "got" /\ (Hold => holdA) /\ a' = "turn" /\ adisk' = "turn" /\ aturns' = aturns + 1
         /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, holdA, crashes, bad>>
EndA == a = "turn" /\ a' = "done" /\ adisk' = "done" /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, aturns, holdA, crashes, bad>>
CrashB == crashes < 2 /\ crashes' = crashes + 1 /\ b' = bdisk /\ UNCHANGED <<msg, bdisk, bturns, holdB, rep, a, adisk, aturns, holdA, bad>>
CrashA == crashes < 2 /\ crashes' = crashes + 1 /\ a' = adisk /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, adisk, aturns, holdA, bad>>
\* The cloud lifts a hold when the site says that message's turn is over.
Lift == \/ holdB /\ b = "done" /\ holdB' = FALSE /\ UNCHANGED <<msg, b, bdisk, bturns, rep, a, adisk, aturns, holdA, crashes, bad>>
        \/ holdA /\ a = "done" /\ holdA' = FALSE /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, a, adisk, aturns, crashes, bad>>
Manage == ((b = "turn" /\ ~holdB) \/ (a = "turn" /\ ~holdA)) /\ bad' = TRUE /\ UNCHANGED <<msg, b, bdisk, bturns, holdB, rep, a, adisk, aturns, holdA, crashes>>

Next == Pass \/ RecvB \/ EndB \/ RecvA \/ HoldA \/ TurnA \/ EndA \/ CrashB \/ CrashA \/ Lift \/ Manage
\* A retry gets through in the end.
Spec == Init /\ [][Next]_vars /\ WF_vars(Pass) /\ SF_vars(RecvB /\ msg' = "ok") /\ WF_vars(EndB) /\ SF_vars(RecvA /\ rep' = "ok") /\ WF_vars(HoldA) /\ WF_vars(TurnA) /\ WF_vars(EndA)
Once == bturns <= 1 /\ aturns <= 1
NoManage == ~bad
Answered == <>(a = "done")
====
