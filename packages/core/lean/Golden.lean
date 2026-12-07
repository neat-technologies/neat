-- The gate verdict model's answer on every status combination of the four
-- conditions buildGateVerdict emits, all required (ADR-281, target 1).
-- `lake env lean Golden.lean` prints it; test/fixtures/formal/gate-verdict.golden.json
-- is that output, and CI regenerates it and fails on any difference.
import NeatProofs
open NeatProofs.Gate

def names : List String := ["blast-radius", "tests", "no-new-divergence", "security"]
def statuses : List Status := [.pass, .fail, .unknown]
def statusName : Status → String
  | .pass => "pass" | .fail => "fail" | .unknown => "unknown"

def combos : List (List Status) :=
  names.foldr (fun _ acc => statuses.flatMap fun s => acc.map (s :: ·)) [[]]

def row (ss : List Status) : String :=
  let cs := (names.zip ss).map fun (n, s) => Condition.mk n s
  let fields := (names.zip ss).map fun (n, s) => s!"\"{n}\":\"{statusName s}\""
  "{" ++ ", ".intercalate fields ++ s!", \"passed\":{verdict names cs}" ++ "}"

#eval IO.println ("[\n" ++ ",\n".intercalate (combos.map row) ++ "\n]")
