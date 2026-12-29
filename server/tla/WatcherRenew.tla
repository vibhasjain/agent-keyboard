---- MODULE WatcherRenew ----
\* A hosted Sprite stays up only while a watcher session prints (spec 39). After 2 h a watcher hands over to a new one,
\* started by the control plane, which may fail or be late. Overlap = FALSE is the naive version: ask, then leave.
CONSTANTS Watchers, First, Overlap
VARIABLES pc, lock, busy
vars == <<pc, lock, busy>>

Init == /\ pc = [w \in Watchers |-> IF w = First THEN "hold" ELSE "none"]
        /\ lock = First
        /\ busy = TRUE

\* 2 h are up: release the lock and ask the control plane for a new watcher, still printing
Ask(w) == /\ pc[w] = "hold" /\ busy
          /\ lock' = "free"
          /\ pc' = [pc EXCEPT ![w] = IF Overlap THEN "handover" ELSE "gone"]
          /\ UNCHANGED busy

\* a requested watcher reaches the Sprite, at any time (or never): it takes the lock or leaves
Arrive(w) == /\ pc[w] = "none"
             /\ pc' = [pc EXCEPT ![w] = IF lock = "free" THEN "hold" ELSE "gone"]
             /\ lock' = IF lock = "free" THEN w ELSE lock
             /\ UNCHANGED busy

\* 20 s later: leave if someone took over, else take the lock back and go on
Settle(w) == /\ pc[w] = "handover"
             /\ pc' = [pc EXCEPT ![w] = IF lock = "free" THEN "hold" ELSE "gone"]
             /\ lock' = IF lock = "free" THEN w ELSE lock
             /\ UNCHANGED busy

TurnEnds == busy /\ busy' = FALSE /\ UNCHANGED <<pc, lock>>
Leave(w) == /\ pc[w] = "hold" /\ ~busy
            /\ pc' = [pc EXCEPT ![w] = "gone"] /\ lock' = "free" /\ UNCHANGED busy

Next == TurnEnds \/ \E w \in Watchers : Ask(w) \/ Arrive(w) \/ Settle(w) \/ Leave(w)
Spec == Init /\ [][Next]_vars

AwakeWhileBusy == busy => \E w \in Watchers : pc[w] \in {"hold", "handover"}
OneHolder == \A a, b \in Watchers : pc[a] = "hold" /\ pc[b] = "hold" => a = b
====
