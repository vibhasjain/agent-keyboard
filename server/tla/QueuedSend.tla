---- MODULE QueuedSend ----
\* One message queued in the bar while a job streams (379b80b, widget/src/jobstore.ts).
\* It sits in the localStorage outbox until the server takes it. Two ways in:
\*   inject: POST /jobs/:id/messages (appendMessage), no idemKey; on error, fall back to submit
\*   submit: POST /messages with idemKey; the server dedups by idemKey, the job frame clears the outbox
\* A reload drops in-flight requests; the restored outbox entry is re-sent by submit.
EXTENDS Naturals
CONSTANTS MaxReloads, IdemOnInject  \* IdemOnInject: inject also carries the idemKey and shares the server's dedup

VARIABLES outbox, req, injected, seen, jobs, reloads
vars == <<outbox, req, injected, seen, jobs, reloads>>

Delivered == injected + jobs

Init == /\ outbox = TRUE
        /\ req = "fresh"      \* this tab still holds the queued item
        /\ injected = 0       \* times it went into the running session
        /\ jobs = 0           \* times it became its own job
        /\ seen = FALSE       \* server has recorded its idemKey
        /\ reloads = 0

SendInject == /\ req = "fresh" /\ req' = "inject"
              /\ UNCHANGED <<outbox, injected, seen, jobs, reloads>>

ServerInject == /\ req = "inject" /\ req' = "injectOk"
                /\ IF IdemOnInject /\ seen THEN UNCHANGED <<injected, seen>>
                   ELSE /\ injected' = injected + 1
                        /\ seen' = (seen \/ IdemOnInject)
                /\ UNCHANGED <<outbox, jobs, reloads>>

InjectNetFail == /\ req = "inject" /\ req' = "injectErr"   \* never reached the server
                 /\ UNCHANGED <<outbox, injected, seen, jobs, reloads>>

ResponseLost == /\ req = "injectOk" /\ req' = "injectErr"  \* server took it, the bar saw an error
                /\ UNCHANGED <<outbox, injected, seen, jobs, reloads>>

InjectDone == /\ req = "injectOk" /\ req' = "none" /\ outbox' = FALSE
              /\ UNCHANGED <<injected, seen, jobs, reloads>>

Fallback == /\ req = "injectErr" /\ req' = "submit"
            /\ UNCHANGED <<outbox, injected, seen, jobs, reloads>>

\* after a reload, the outbox restore re-sends by submit
Restore == /\ req = "none" /\ outbox /\ req' = "submit"
           /\ UNCHANGED <<outbox, injected, seen, jobs, reloads>>

ServerSubmit == /\ req = "submit" /\ req' = "submitOk"
                /\ IF seen THEN UNCHANGED <<jobs, seen>>
                   ELSE /\ jobs' = jobs + 1 /\ seen' = TRUE
                /\ UNCHANGED <<outbox, injected, reloads>>

JobFrame == /\ req = "submitOk" /\ req' = "none" /\ outbox' = FALSE
            /\ UNCHANGED <<injected, seen, jobs, reloads>>

Reload == /\ reloads < MaxReloads /\ req # "none"
          /\ reloads' = reloads + 1 /\ req' = "none"
          /\ UNCHANGED <<outbox, injected, seen, jobs>>

Next == SendInject \/ ServerInject \/ InjectNetFail \/ ResponseLost \/ InjectDone
        \/ Fallback \/ Restore \/ ServerSubmit \/ JobFrame \/ Reload
Spec == Init /\ [][Next]_vars

AtMostOnce == Delivered <= 1
NoLoss == ~outbox => Delivered >= 1
====
