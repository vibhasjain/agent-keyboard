---- MODULE PasteSignIn ----
\* An MCP sign-in Claude Code runs itself, finished by pasting its localhost link into a secret card
\* (server/src/mcpauth.ts cliSignIn / finishPastedSignIn). The card starts the next turn when it gets its answer.
\* Mode "wait" (shipped): the card is answered once Claude Code has saved the login; taps share one hand-over.
\* Mode "early": answered as soon as the link is handed over. Fails: the turn starts without the tools.
\* Mode "each": every tap hands the link over. Fails: the code is spent twice.
\* A restart drops the waiting login; a later paste must then be told so, never left hanging or called saved.
EXTENDS Naturals, FiniteSets
CONSTANTS Mode, Taps
VARIABLES login, handed, saved, tap, bare
vars == <<login, handed, saved, tap, bare>>
\* login: waiting | exchanging | done | gone.  tap[t]: none | waiting | ok | expired.  bare: a turn began without the tools.
Init == login = "waiting" /\ handed = 0 /\ saved = FALSE /\ tap = [t \in Taps |-> "none"] /\ bare = FALSE
Tap(t) == /\ tap[t] = "none"
          /\ IF login = "gone" THEN tap' = [tap EXCEPT ![t] = "expired"] /\ UNCHANGED <<login, handed>>
             ELSE /\ tap' = [tap EXCEPT ![t] = "waiting"]
                  /\ handed' = IF login = "waiting" \/ Mode = "each" THEN handed + 1 ELSE handed
                  /\ login' = IF login = "waiting" THEN "exchanging" ELSE login
          /\ UNCHANGED <<saved, bare>>
Save == login = "exchanging" /\ login' = "done" /\ saved' = TRUE /\ UNCHANGED <<handed, tap, bare>>
Answer(t) == /\ tap[t] = "waiting" /\ (saved \/ Mode = "early")
             /\ tap' = [tap EXCEPT ![t] = "ok"] /\ bare' = (bare \/ ~saved) /\ UNCHANGED <<login, handed, saved>>
\* The server restarts: the login and every open request die with it (the card shows "Not saved").
Restart == /\ login \in {"waiting", "exchanging"} /\ login' = "gone"
           /\ tap' = [t \in Taps |-> IF tap[t] = "waiting" THEN "expired" ELSE tap[t]] /\ UNCHANGED <<handed, saved, bare>>
Next == Save \/ Restart \/ \E t \in Taps : Tap(t) \/ Answer(t)
Spec == Init /\ [][Next]_vars /\ WF_vars(Save) /\ \A t \in Taps : WF_vars(Tap(t)) /\ WF_vars(Answer(t))
ToolsReady == ~bare
Once == handed <= 1
OkMeansSaved == \A t \in Taps : tap[t] = "ok" => saved
AllAnswered == <>(\A t \in Taps : tap[t] \in {"ok", "expired"})
====
