---- MODULE Relay ----
\* A message from a site's agent that may not manage sites, to one that may (spec 47; agent-keyboard-cloud send_message and held()
\* in src/mcp.mjs). While the receiving agent works on it, its manage tools are refused; same for a site it passes the message on to.
\* Site 1 gets the message from a site with teammates; site 2 gets one from site 1's agent while that works on it.
\* First (shipped): the hold is written before the message is sent. Without it: the agent can act before the hold exists.
\* Chain (shipped): a held site's messages are held too. Without it: site 2 does what site 1 couldn't.
\* Lost (shipped): a job its server no longer knows (restarted; the work resumes under a new id) still holds. Without it: a restart frees it.
EXTENDS Naturals
CONSTANTS First, Chain, Lost
S == {1, 2}
VARIABLES send, hold, known, job, turn, bad
vars == <<send, hold, known, job, turn, bad>>
\* send: our server's step per message. hold: the row. known: the row has the job id. job: what the site's server says about that id.
\* turn: whose work the site's agent is on. bad: a manage tool ran for a relayed message.
Init == /\ send = [s \in S |-> "no"] /\ hold = [s \in S |-> FALSE] /\ known = [s \in S |-> FALSE]
        /\ job = [s \in S |-> "none"] /\ turn = [s \in S |-> "idle"] /\ bad = FALSE

Held(s) == hold[s] /\ (~known[s] \/ job[s] = "running" \/ (Lost /\ job[s] = "lost"))
Begin(s) == /\ send[s] = "no" /\ (s = 2 => turn[1] = "relayed")
            /\ LET h == s = 1 \/ (Chain /\ Held(1)) IN
               /\ send' = [send EXCEPT ![s] = IF h THEN "post" ELSE "postfree"]
               /\ hold' = [hold EXCEPT ![s] = h /\ First]
            /\ UNCHANGED <<known, job, turn, bad>>
Post(s) == /\ send[s] \in {"post", "postfree"} /\ job' = [job EXCEPT ![s] = "queued"]
           /\ send' = [send EXCEPT ![s] = IF @ = "post" THEN "save" ELSE "sent"] /\ UNCHANGED <<hold, known, turn, bad>>
Save(s) == /\ send[s] = "save" /\ hold' = [hold EXCEPT ![s] = TRUE] /\ known' = [known EXCEPT ![s] = TRUE]
           /\ send' = [send EXCEPT ![s] = "sent"] /\ UNCHANGED <<job, turn, bad>>
\* Our server dies between two steps.
Die(s) == /\ send[s] \in {"post", "save"} /\ send' = [send EXCEPT ![s] = "died"] /\ UNCHANGED <<hold, known, job, turn, bad>>

Run(s) == /\ job[s] = "queued" /\ turn[s] = "idle" /\ job' = [job EXCEPT ![s] = "running"]
          /\ turn' = [turn EXCEPT ![s] = "relayed"] /\ UNCHANGED <<send, hold, known, bad>>
Own(s) == /\ turn[s] = "idle" /\ turn' = [turn EXCEPT ![s] = "owner"] /\ UNCHANGED <<send, hold, known, job, bad>>
Finish(s) == /\ turn[s] # "idle" /\ turn' = [turn EXCEPT ![s] = "idle"]
             /\ job' = [job EXCEPT ![s] = IF turn[s] = "relayed" /\ @ = "running" THEN "done" ELSE @] /\ UNCHANGED <<send, hold, known, bad>>
\* The site's server restarts mid-turn and resumes the work under an id we don't know.
Restart(s) == /\ turn[s] = "relayed" /\ job[s] = "running" /\ job' = [job EXCEPT ![s] = "lost"] /\ UNCHANGED <<send, hold, known, turn, bad>>
Sweep(s) == /\ hold[s] /\ known[s] /\ job[s] = "done" /\ hold' = [hold EXCEPT ![s] = FALSE] /\ UNCHANGED <<send, known, job, turn, bad>>
Manage(s) == /\ turn[s] # "idle" /\ ~Held(s) /\ bad' = (bad \/ turn[s] = "relayed") /\ UNCHANGED <<send, hold, known, job, turn>>

Next == \E s \in S : Begin(s) \/ Post(s) \/ Save(s) \/ Die(s) \/ Run(s) \/ Own(s) \/ Finish(s) \/ Restart(s) \/ Sweep(s) \/ Manage(s)
Spec == Init /\ [][Next]_vars

NoManage == ~bad
\* The owner gets the tools back once the message is dealt with, and isn't blocked by one still waiting in the queue.
OwnerFree == \A s \in S : send[s] = "sent" /\ job[s] \in {"queued", "done"} => ~Held(s)
====
