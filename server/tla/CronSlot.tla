---- MODULE CronSlot ----
EXTENDS Naturals
CONSTANTS Callers, Serialized

VARIABLES pc, stamped, fired, lock
vars == <<pc, stamped, fired, lock>>

Init == /\ pc = [c \in Callers |-> "idle"]
        /\ stamped = FALSE  \* slot marked as run
        /\ fired = 0        \* times the prompt was sent
        /\ lock = "none"    \* who holds the cycle chain

Start(c) == /\ pc[c] = "idle"
            /\ (Serialized => lock = "none")
            /\ lock' = IF Serialized THEN c ELSE lock
            /\ pc' = [pc EXCEPT ![c] = "read"]
            /\ UNCHANGED <<stamped, fired>>

\* read the slot; the await between read and stamp is the gap
Read(c) == /\ pc[c] = "read"
           /\ pc' = [pc EXCEPT ![c] = IF stamped THEN "done" ELSE "fire"]
           /\ UNCHANGED <<stamped, fired, lock>>

Fire(c) == /\ pc[c] = "fire"
           /\ fired' = fired + 1
           /\ stamped' = TRUE
           /\ pc' = [pc EXCEPT ![c] = "done"]
           /\ UNCHANGED lock

Finish(c) == /\ pc[c] = "done"
             /\ lock' = IF lock = c THEN "none" ELSE lock
             /\ pc' = [pc EXCEPT ![c] = "end"]
             /\ UNCHANGED <<stamped, fired>>

Next == \E c \in Callers : Start(c) \/ Read(c) \/ Fire(c) \/ Finish(c)
Spec == Init /\ [][Next]_vars

AtMostOnce == fired <= 1
====
