---- MODULE Disconnect ----
\* Disconnecting one connected AI (spec 46; agent-keyboard-cloud src/mcp.mjs) while it refreshes, reconnects or calls /mcp.
\* A connection is a row { gen }; codes and tokens carry the gen of the row they were approved under.
\* Mode "gen" (shipped): a credential works only while the row exists with its gen.
\* Mode "row": it only needs the row to exist. Fails: a refresh in flight during the disconnect works again after a reconnect.
\* Mode "tokens": no row, disconnect just deletes tokens. Fails: a refresh in flight writes new ones afterwards.
\* RevokeAny: the app's own disconnect (/oauth/revoke) drops whatever row is there, not only its token's gen. Fails: a token
\* left from before a disconnect ends a newer approval.
\* UsePut: "last used" is a blind write, not compare-and-swap. Fails: it brings the removed row back.
EXTENDS Naturals
CONSTANTS Mode, UsePut, RevokeAny, MaxApprove, MaxDisc

VARIABLES row, gens, creds, flight, used, disc, ep, approvals, wrong
vars == <<row, gens, creds, flight, used, disc, ep, approvals, wrong>>
\* row: 0 = none, else its gen.  creds: codes and tokens at rest, [gen, ep] (ep = disconnects before its approval)
\* flight: one /oauth/token request.  used: the row gen a last-used update has read (0 = no update running)
None == [st |-> "none", gen |-> 0, ep |-> 0]
Works(c) == Mode = "tokens" \/ (row # 0 /\ (Mode = "row" \/ c.gen = row))

Init == row = 0 /\ gens = 0 /\ creds = {} /\ flight = None /\ used = 0 /\ disc = FALSE /\ ep = 0 /\ approvals = 0 /\ wrong = FALSE

\* Allow: keeps a live row's gen (a second install with the same client stays connected), else makes one. Issues a code.
Approve == /\ approvals < MaxApprove /\ approvals' = approvals + 1
           /\ row' = IF row = 0 THEN gens + 1 ELSE row
           /\ gens' = IF row = 0 THEN gens + 1 ELSE gens
           /\ creds' = creds \cup {[gen |-> row', ep |-> ep]}
           /\ UNCHANGED <<flight, used, disc, ep, wrong>>

\* /oauth/token with a code or refresh token: take it (single use), check the row, write the new tokens.
Take == /\ flight.st = "none"
        /\ \E c \in creds : creds' = creds \ {c} /\ flight' = [st |-> "taken", gen |-> c.gen, ep |-> c.ep]
        /\ UNCHANGED <<row, gens, used, disc, ep, approvals, wrong>>
Check == /\ flight.st = "taken"
         /\ flight' = IF Works(flight) THEN [flight EXCEPT !.st = "ok"] ELSE None
         /\ UNCHANGED <<row, gens, creds, used, disc, ep, approvals, wrong>>
Write == /\ flight.st = "ok" /\ flight' = None
         /\ creds' = creds \cup {[gen |-> flight.gen, ep |-> flight.ep]}
         /\ UNCHANGED <<row, gens, used, disc, ep, approvals, wrong>>

\* /mcp with a working token: read the row, then write `used`.
UsedRead == /\ used = 0 /\ row # 0 /\ (\E c \in creds : Works(c)) /\ used' = row
            /\ UNCHANGED <<row, gens, creds, flight, disc, ep, approvals, wrong>>
UsedWrite == /\ used # 0 /\ used' = 0 /\ row' = IF UsePut THEN used ELSE row
             /\ UNCHANGED <<gens, creds, flight, disc, ep, approvals, wrong>>

\* Disconnect: delete the row, then clean up the tokens it issued.
DropRow == /\ ~disc /\ ep < MaxDisc /\ approvals > 0 /\ disc' = TRUE /\ row' = 0 /\ ep' = ep + 1
           /\ UNCHANGED <<gens, creds, flight, used, approvals, wrong>>
Cleanup == /\ disc /\ disc' = FALSE /\ creds' = {c \in creds : c.ep >= ep}
           /\ UNCHANGED <<row, gens, flight, used, ep, approvals, wrong>>

\* /oauth/revoke with a token at rest: delete the row if it has the token's gen (one statement), then clean up as above.
Revoke == /\ ~disc /\ ep < MaxDisc
          /\ \E c \in creds : /\ row # 0 /\ (RevokeAny \/ c.gen = row)
                             /\ wrong' = (wrong \/ c.ep # ep)
          /\ disc' = TRUE /\ row' = 0 /\ ep' = ep + 1
          /\ UNCHANGED <<gens, creds, flight, used, approvals>>

Next == Revoke \/ Approve \/ Take \/ Check \/ Write \/ UsedRead \/ UsedWrite \/ DropRow \/ Cleanup
Spec == Init /\ [][Next]_vars

\* Once a disconnect has answered, nothing approved before it works, even after connecting again.
StaysOut == ~disc => \A c \in creds : Works(c) => c.ep = ep
\* Disconnecting never costs a connection approved after it.
NewWorks == \A c \in creds : (c.ep = ep /\ row # 0) => Works(c)
\* A revoke never ends a connection approved after the token it was sent.
RevokesOwn == ~wrong
====
