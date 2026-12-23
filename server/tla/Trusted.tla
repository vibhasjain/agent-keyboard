---- MODULE Trusted ----
\* Trusted mode for one site (spec 47 part 3; agent-keyboard-cloud applyPerms in src/server.mjs): the switch can flip, and the
\* owner can change the site's own choice, while its Sprite is still being set up for the last change. Two servers, a pass that
\* can fail (Sprite unreachable) or die halfway, and an hourly sweep that retries whatever isn't settled.
\* Live (shipped): a site agent's call is checked against the switch as it is now. Without it (the grant carries what it was given
\* with): the agent keeps its access until the Sprite can be reached.
\* Lock (shipped): one pass per site at a time. Without it: two passes leave the Sprite set up for the other one's answer.
\* Snap (shipped): the site's own choice is saved in the same write as the first grant. Without it (a second write): dying in
\* between makes the grant look like the owner's choice, so it stays on after trusted mode goes off.
EXTENDS Naturals
CONSTANTS Live, Lock, Snap, MaxFlips, MaxFaults
Srv == {1, 2}

VARIABLES trusted, choice, own, granted, sprite, unsure, todo, pc, w, lock, flips, faults
vars == <<trusted, choice, own, granted, sprite, unsure, todo, pc, w, lock, flips, faults>>
\* choice: what the owner last chose for this site (what must come back). own: the saved choice, "none" until trusted mode or the
\* owner first writes it (then the grant is the choice). granted: the site's grant. sprite: what the Sprite is set up for.
\* unsure: a pass wrote the grant and hasn't confirmed the Sprite. todo/pc/w: each server's passes, one after another.
Own == IF own = "none" THEN granted ELSE own = "yes"
Want == trusted \/ Own
Str(b) == IF b THEN "yes" ELSE "no"
Unsettled == unsure \/ granted # Want

Init == /\ trusted = FALSE /\ choice \in BOOLEAN /\ own = "none" /\ granted = choice /\ sprite = choice /\ unsure = FALSE
        /\ todo = [s \in Srv |-> FALSE] /\ pc = [s \in Srv |-> "idle"] /\ w = [s \in Srv |-> FALSE] /\ lock = 0 /\ flips = 0 /\ faults = 0

Flip == /\ flips < MaxFlips /\ flips' = flips + 1 /\ trusted' = ~trusted
        /\ \E s \in Srv : todo' = [todo EXCEPT ![s] = TRUE]
        /\ UNCHANGED <<choice, own, granted, sprite, unsure, pc, w, lock, faults>>
Choose == /\ flips < MaxFlips /\ flips' = flips + 1 /\ choice' = ~choice /\ own' = Str(~choice)
          /\ \E s \in Srv : todo' = [todo EXCEPT ![s] = TRUE]
          /\ UNCHANGED <<trusted, granted, sprite, unsure, pc, w, lock, faults>>
Sweep == /\ Unsettled /\ \E s \in Srv : ~todo[s] /\ todo' = [todo EXCEPT ![s] = TRUE]
         /\ UNCHANGED <<trusted, choice, own, granted, sprite, unsure, pc, w, lock, flips, faults>>

Go(s, to) == pc' = [pc EXCEPT ![s] = to]
Free(s) == lock' = IF lock = s THEN 0 ELSE lock
Start(s) == /\ todo[s] /\ pc[s] = "idle" /\ (Lock => lock = 0)
            /\ todo' = [todo EXCEPT ![s] = FALSE] /\ lock' = (IF Lock THEN s ELSE 0) /\ Go(s, "read")
            /\ UNCHANGED <<trusted, choice, own, granted, sprite, unsure, w, flips, faults>>
Read(s) == /\ pc[s] = "read" /\ w' = [w EXCEPT ![s] = Want]
           /\ IF Unsettled THEN Go(s, "write") /\ UNCHANGED lock ELSE Go(s, "idle") /\ Free(s)
           /\ UNCHANGED <<trusted, choice, own, granted, sprite, unsure, todo, flips, faults>>
Write(s) == /\ pc[s] = "write" /\ granted' = w[s] /\ unsure' = TRUE
            /\ own' = (IF Snap THEN Str(Own) ELSE own) /\ Go(s, IF Snap THEN "exec" ELSE "snap")
            /\ UNCHANGED <<trusted, choice, sprite, todo, w, lock, flips, faults>>
\* Only without Snap. It remembers the right value, so the only thing wrong is the gap.
SnapLate(s) == /\ pc[s] = "snap" /\ own' = (IF own = "none" THEN Str(choice) ELSE own) /\ Go(s, "exec")
               /\ UNCHANGED <<trusted, choice, granted, sprite, unsure, todo, w, lock, flips, faults>>
Exec(s) == /\ pc[s] = "exec" /\ sprite' = w[s] /\ Go(s, "ok")
           /\ UNCHANGED <<trusted, choice, own, granted, unsure, todo, w, lock, flips, faults>>
Ok(s) == /\ pc[s] = "ok" /\ unsure' = FALSE /\ Go(s, "idle") /\ Free(s)
         /\ UNCHANGED <<trusted, choice, own, granted, sprite, todo, w, flips, faults>>
\* The pass fails, or its server dies, anywhere; the lock runs out.
Die(s) == /\ pc[s] # "idle" /\ faults < MaxFaults /\ faults' = faults + 1 /\ Go(s, "idle") /\ Free(s)
          /\ UNCHANGED <<trusted, choice, own, granted, sprite, unsure, todo, w, flips>>

Next == Flip \/ Choose \/ Sweep \/ \E s \in Srv : Start(s) \/ Read(s) \/ Write(s) \/ SnapLate(s) \/ Exec(s) \/ Ok(s) \/ Die(s)
Spec == Init /\ [][Next]_vars

\* An agent never has access the owner has switched off, not even while a pass is running or after one failed.
OffIsOff == (granted /\ (Live => Want)) => (trusted \/ choice)
\* Trusted mode never loses the owner's own choice.
KeepsChoice == own # "none" => own = Str(choice)
\* Nothing running and nothing for the sweep to find: the grant and the Sprite are what the owner asked for.
Settled == (\A s \in Srv : pc[s] = "idle" /\ ~todo[s]) /\ ~Unsettled => granted = (trusted \/ choice) /\ sprite = granted
====
