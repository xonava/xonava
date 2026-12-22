// The operations `compareReleases` times: the name shown in the table and the calls per round. The worker attaches the code.
export const OPERATIONS = [
  { name: "list: offset page 3 of a filtered group", count: 400 },
  { name: "list: deep offset page (offset 5000)", count: 100 },
  { name: "get by id", count: 2000 },
  { name: "update one row", count: 1000 },
  { name: "dispatch tick: claim 10 due jobs", count: 50 },
  { name: "prune batch: 100 finished jobs", count: 20 },
]
