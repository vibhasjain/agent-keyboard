---- MODULE Approval ----
\* An AI's risky action waits for the owner's tap (spec 47 part 2; agent-keyboard-cloud src/approvals.mjs).
\* One row per request: waiting -> running -> done, or waiting -> denied. Two tabs (or instances) can tap at once.
\* Cas (shipped): a tap moves the row in one compare-and-swap, so only one tap wins. Without it (read, then write): runs twice, or
\* runs after a "Don't allow" that was saved.
\* Stored (shipped): approving runs the action saved with the row. Without it (runs what the AI last sent): runs what nobody saw.
\* Retry: a restart mid-action runs it again. Fails: a domain is bought twice. Shipped: it stays "running" and the page says to check.
EXTENDS Naturals, Sequences
CONSTANTS Cas, Stored, Retry
Tabs == {1, 2}

VARIABLES row, latest, tab, job, runs, saidNo, lost
vars == <<row, latest, tab, job, runs, saidNo, lost>>
\* row: [st, act] the request; act 1 is what the page shows. latest: what the AI last sent. tab[t]: what the tab's tap has read.
\* job: the background run. runs: the actions that took effect. saidNo: a "Don't allow" was saved. lost: the restart happened.
Init == /\ row = [st |-> "waiting", act |-> 1] /\ latest = 1 /\ tab = [t \in Tabs |-> "idle"]
        /\ job = "none" /\ runs = <<>> /\ saidNo = FALSE /\ lost = FALSE

\* The AI asks for something else: a new row in the real thing, so this one doesn't change.
AskOther == latest = 1 /\ latest' = 2 /\ UNCHANGED <<row, tab, job, runs, saidNo, lost>>

Expire == row.st = "waiting" /\ row' = [row EXCEPT !.st = "expired"] /\ UNCHANGED <<latest, tab, job, runs, saidNo, lost>>

Read(t) == tab[t] = "idle" /\ row.st = "waiting" /\ tab' = [tab EXCEPT ![t] = "read"]
           /\ UNCHANGED <<row, latest, job, runs, saidNo, lost>>
Can(t) == tab[t] = "read" /\ (Cas => row.st = "waiting")
Yes(t) == /\ Can(t) /\ tab' = [tab EXCEPT ![t] = "yes"]
          /\ row' = [row EXCEPT !.st = "running"] /\ job' = "go"
          /\ UNCHANGED <<latest, runs, saidNo, lost>>
No(t) == /\ Can(t) /\ tab' = [tab EXCEPT ![t] = "no"]
         /\ row' = [row EXCEPT !.st = "denied"] /\ saidNo' = TRUE
         /\ UNCHANGED <<latest, job, runs, lost>>

Effect == job = "go" /\ runs' = Append(runs, IF Stored THEN row.act ELSE latest) /\ job' = "saving"
          /\ UNCHANGED <<row, latest, tab, saidNo, lost>>
Save == job = "saving" /\ job' = "none" /\ row' = [row EXCEPT !.st = "done"]
        /\ UNCHANGED <<latest, tab, runs, saidNo, lost>>
Restart == /\ ~lost /\ job # "none" /\ lost' = TRUE /\ job' = IF Retry THEN "go" ELSE "none"
           /\ UNCHANGED <<row, latest, tab, runs, saidNo>>

Next == AskOther \/ Expire \/ Effect \/ Save \/ Restart \/ \E t \in Tabs : Read(t) \/ Yes(t) \/ No(t)
Spec == Init /\ [][Next]_vars

Once == Len(runs) <= 1
OnlyApproved == Len(runs) > 0 => \E t \in Tabs : tab[t] = "yes"
AsShown == \A i \in 1..Len(runs) : runs[i] = 1
NoMeansNo == saidNo => (runs = <<>> /\ job = "none")
====
