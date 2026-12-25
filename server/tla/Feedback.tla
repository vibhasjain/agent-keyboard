---- MODULE Feedback ----
\* A hosted site's report (spec 23): the control plane saves it, answers the sender, and delivers it to halo's inbox until
\* halo answers (agent-keyboard-cloud src/server.mjs fileReport, every("feedback")); halo files one note per id
\* (server/src/index.ts feedback-inbox). A delivery can time out here and still be handled there later, next to its retry.
\* Serial = FALSE: halo checks for the id and writes with no lock. Fails: two deliveries both see no note.
\* Cas = FALSE: clearing `pending` is a blind write. Fails: it drops a status our reply set in between.
EXTENDS Naturals
CONSTANTS Serial, Cas, MaxTries

VARIABLES pending, status, tries, req, notes, clear
vars == <<pending, status, tries, req, notes, clear>>
\* req[i]: none | sent | checked (saw no note) | answered.  clear: the update of `pending`, [on, seen status]
T == 1..MaxTries
Init == pending = TRUE /\ status = "received" /\ tries = 0 /\ req = [i \in T |-> "none"] /\ notes = 0 /\ clear = [on |-> FALSE, saw |-> "received"]

\* The minute loop sends again whether or not an earlier try is still on its way (timed out, or a lock that ran out).
Send == /\ pending /\ tries < MaxTries /\ tries' = tries + 1 /\ req' = [req EXCEPT ![tries + 1] = "sent"]
        /\ UNCHANGED <<pending, status, notes, clear>>
\* A restart loses a request that isn't done.
Lose == /\ \E i \in T : i < MaxTries /\ req[i] \in {"sent", "checked"} /\ req' = [req EXCEPT ![i] = "none"]
        /\ UNCHANGED <<pending, status, tries, notes, clear>>
Check(i) == /\ req[i] = "sent" /\ (Serial => \A j \in T : req[j] # "checked")
            /\ req' = [req EXCEPT ![i] = IF notes > 0 THEN "answered" ELSE "checked"]
            /\ UNCHANGED <<pending, status, tries, notes, clear>>
Write(i) == /\ req[i] = "checked" /\ notes' = notes + 1 /\ req' = [req EXCEPT ![i] = "answered"]
            /\ UNCHANGED <<pending, status, tries, clear>>
ClearRead == /\ ~clear.on /\ pending /\ (\E i \in T : req[i] = "answered") /\ clear' = [on |-> TRUE, saw |-> status]
             /\ UNCHANGED <<pending, status, tries, req, notes>>
ClearWrite == /\ clear.on /\ clear' = [clear EXCEPT !.on = FALSE]
              /\ IF Cas /\ clear.saw # status THEN UNCHANGED <<pending, status>> ELSE pending' = FALSE /\ status' = clear.saw
              /\ UNCHANGED <<tries, req, notes>>
\* halo's agent replies once there is a note.
Reply == notes > 0 /\ status = "received" /\ status' = "done" /\ UNCHANGED <<pending, tries, req, notes, clear>>

Next == Send \/ Lose \/ (\E i \in T : Check(i) \/ Write(i)) \/ ClearRead \/ ClearWrite \/ Reply
Spec == Init /\ [][Next]_vars /\ WF_vars(Send) /\ WF_vars(ClearRead) /\ WF_vars(ClearWrite) /\ \A i \in T : WF_vars(Check(i)) /\ WF_vars(Write(i))

Once == notes <= 1
NotLost == ~pending => notes = 1
StatusKept == [][status = "done" => status' = "done"]_vars
Arrives == <>(notes = 1)
====
