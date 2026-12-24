PW=$(jq -r '.password' ~/.config/opencode/service.json)
curl -sS -u "opencode:$PW" http://127.0.0.1:49374/api/model \
  | jq -r '.data[]
      | select(.providerID=="opencode" or .providerID=="kilo")
      | select((.id|test("free";"i")))
      | "\(.providerID)/\(.id)"' \
  | sort
