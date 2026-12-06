---- MODULE TurnShown ----
\* One streaming-session turn as the bar shows it (widget/src/jobstore.ts + chat.ts).
\* The question (Q) and reply (R) can show from three places: the fetched history
\* (histQ/histR), the live turns onTurnComplete pushes (liveQ/liveR), and the working
\* block (the active prompt, hidden when history's last question is the same).
\* The server writes Q and R into the session JSONL (what GET /conversation reads) and ends
\* the turn; the result frame reaches the bar only if the stream is up. A dropped stream
\* re-attaches; if the turn ended meanwhile, the job frame says idle (or the session closed)
\* and no result is replayed. The panel refetches history when liveTurns' count differs
\* from lastLoad (-1 = forced). A fetch reads the server at some point, applies later.
\*   FixReplyRace (fa05cd7): reconcile keeps the live reply until history has it
\*   FixUnseen (19ee93a): a turn that ended unseen clears the prompt and forces a refetch
\*   FixInflight: a fetch already in flight doesn't cancel a refetch forced meanwhile (-2 marks it)
\*   ReplyLag: the CLI queues session-file rows and flushes them every 100 ms, so R can land after the result event
EXTENDS Integers
CONSTANTS FixReplyRace, FixUnseen, FixInflight, ReplyLag, MaxDrops

VARIABLES srvQ, srvR, srvEnded, stream, drops, working, active,
          liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad
vars == <<srvQ, srvR, srvEnded, stream, drops, working, active,
          liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad>>
srv == <<srvQ, srvR, srvEnded>>
B(x) == IF x THEN 1 ELSE 0
LiveCount == B(liveQ) + B(liveR)

Init == /\ srvQ = FALSE /\ srvR = FALSE /\ srvEnded = FALSE
        /\ stream = "up" /\ drops = 0
        /\ working = TRUE /\ active = TRUE     \* just sent; the panel is open, history loaded
        /\ liveQ = FALSE /\ liveR = FALSE /\ histQ = FALSE /\ histR = FALSE
        /\ fetch = "none" /\ snapQ = FALSE /\ snapR = FALSE
        /\ lastLoad \in {0, -1}   \* -1: the panel opened (or the tab came back) mid-turn, so a fetch is due

\* -- server: Q is written first; R may land in the JSONL before or after the turn ends
SaveQ == ~srvQ /\ srvQ' = TRUE /\ UNCHANGED <<srvR, srvEnded, stream, drops, working, active, liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad>>
SaveR == srvQ /\ ~srvR /\ srvR' = TRUE /\ UNCHANGED <<srvQ, srvEnded, stream, drops, working, active, liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad>>
End   == srvQ /\ ~srvEnded /\ (ReplyLag \/ srvR) /\ srvEnded' = TRUE /\ UNCHANGED <<srvQ, srvR, stream, drops, working, active, liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad>>

\* -- stream
Result == /\ stream = "up" /\ srvEnded /\ working        \* onTurnComplete
          /\ liveQ' = TRUE /\ liveR' = TRUE /\ active' = FALSE /\ working' = FALSE
          /\ UNCHANGED <<srvQ, srvR, srvEnded, stream, drops, histQ, histR, fetch, snapQ, snapR, lastLoad>>
Drop == /\ stream = "up" /\ working /\ drops < MaxDrops
        /\ stream' = "down" /\ drops' = drops + 1
        /\ UNCHANGED <<srvQ, srvR, srvEnded, working, active, liveQ, liveR, histQ, histR, fetch, snapQ, snapR, lastLoad>>
Reattach == /\ stream = "down" /\ stream' = "up"
            /\ IF srvEnded   \* job frame idle:true, or the replayed 'closed' (finishSession)
               THEN /\ working' = FALSE
                    /\ IF FixUnseen /\ active THEN active' = FALSE /\ lastLoad' = -1
                                              ELSE UNCHANGED <<active, lastLoad>>
               ELSE UNCHANGED <<working, active, lastLoad>>
            /\ UNCHANGED <<srvQ, srvR, srvEnded, drops, liveQ, liveR, histQ, histR, fetch, snapQ, snapR>>

\* -- history refetch (loadHistory), reconcileLiveTurns on apply
StartLoad == /\ fetch = "none" /\ LiveCount # lastLoad /\ fetch' = "sent"
             /\ lastLoad' = IF FixInflight THEN -2 ELSE lastLoad
             /\ UNCHANGED <<srvQ, srvR, srvEnded, stream, drops, working, active, liveQ, liveR, histQ, histR, snapQ, snapR>>
Read == /\ fetch = "sent" /\ fetch' = "read" /\ snapQ' = srvQ /\ snapR' = srvR
        /\ UNCHANGED <<srvQ, srvR, srvEnded, stream, drops, working, active, liveQ, liveR, histQ, histR, lastLoad>>
Apply == /\ fetch = "read" /\ fetch' = "none" /\ histQ' = snapQ /\ histR' = snapR
         /\ IF liveQ /\ snapQ
            THEN IF liveR /\ ~snapR /\ FixReplyRace
                 THEN liveQ' = FALSE /\ liveR' = liveR             \* keep the reply until history has it
                 ELSE liveQ' = FALSE /\ liveR' = FALSE
            ELSE IF ~liveQ /\ liveR /\ snapR THEN liveQ' = liveQ /\ liveR' = FALSE  \* orphan reply matched by text
            ELSE UNCHANGED <<liveQ, liveR>>
         /\ lastLoad' = IF FixInflight /\ lastLoad # -2 THEN lastLoad ELSE B(liveQ') + B(liveR')
         /\ UNCHANGED <<srvQ, srvR, srvEnded, stream, drops, working, active, snapQ, snapR>>

Next == SaveQ \/ SaveR \/ End \/ Result \/ Drop \/ Reattach \/ StartLoad \/ Read \/ Apply
Spec == Init /\ [][Next]_vars
        /\ WF_vars(SaveQ) /\ WF_vars(SaveR) /\ WF_vars(End) /\ WF_vars(Result) /\ WF_vars(Reattach)
        /\ WF_vars(StartLoad) /\ WF_vars(Read) /\ WF_vars(Apply)

QShown == B(histQ) + B(liveQ) + B(working /\ active /\ ~histQ)
RShown == B(histR) + B(liveR)
Done == srvEnded /\ ~working

\* Not an invariant: a fetch that lands just before the result frame shows Q and R twice
\* until the refetch that frame triggers. Once the turn is over, the bar settles on the question and the reply, once each, without a refresh.
Settles == <>[](Done /\ QShown = 1 /\ RShown = 1)
====
