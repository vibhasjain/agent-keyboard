---- MODULE SignIn ----
\* One MCP sign-in link whose /oauth/callback is loaded more than once (server/src/mcpauth.ts; fb_4e7410feeb70).
\* Mode "share" (shipped): the first load starts the exchange, every load waits for it and shows its result.
\* Mode "take": the first load removes the link. Fails: a second load says "expired" though the sign-in works.
\* Mode "keep": every load exchanges the code. Fails: the provider refuses the second one.
EXTENDS Naturals, FiniteSets
CONSTANTS Mode, Loads
VARIABLES link, used, connected, st
vars == <<link, used, connected, st>>
\* st[l]: none | exchanging | waiting | ok | bad.  used: exchanges the provider has seen (it accepts the first).
Init == link = "open" /\ used = 0 /\ connected = FALSE /\ st = [l \in Loads |-> "none"]
Load(l) == /\ st[l] = "none"
           /\ st' = [st EXCEPT ![l] = IF link = "open" THEN "exchanging" ELSE IF Mode = "share" THEN "waiting" ELSE "bad"]
           /\ link' = IF Mode = "keep" THEN link ELSE "started"
           /\ UNCHANGED <<used, connected>>
Exchange(l) == /\ st[l] = "exchanging" /\ used' = used + 1
               /\ st' = [st EXCEPT ![l] = IF used = 0 THEN "ok" ELSE "bad"]
               /\ connected' = (connected \/ used = 0) /\ UNCHANGED link
Show(l) == /\ st[l] = "waiting" /\ connected /\ st' = [st EXCEPT ![l] = "ok"] /\ UNCHANGED <<link, used, connected>>
Next == \E l \in Loads : Load(l) \/ Exchange(l) \/ Show(l)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
\* The provider accepts, so no load reports a failure, the code is spent once, and every load gets its answer.
NoFalseError == \A l \in Loads : st[l] # "bad"
Once == used <= 1
AllAnswered == <>(\A l \in Loads : st[l] = "ok")
====
