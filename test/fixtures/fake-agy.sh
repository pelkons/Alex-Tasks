#!/usr/bin/env bash
# a stand-in for the Antigravity CLI: records its arguments, the settings overlay and the workspace MCP config, and prints a stream-json run
# (the event shapes of https://antigravity.google/docs/cli/headless). FAKE_AGY_MODE=auth prints the not-signed-in result instead.
printf '%s\n' "$@" > "$FAKE_ARGS_FILE"
prev=""; for a in "$@"; do [ "$prev" = "--settings" ] && cp "$a" "$FAKE_SETTINGS_COPY"; prev="$a"; done
[ -f .agents/mcp_config.json ] && cp .agents/mcp_config.json "$FAKE_MCP_COPY"
[ -n "$FAKE_STDIN_COPY" ] && cat > "$FAKE_STDIN_COPY"
if [ "$FAKE_AGY_MODE" = "auth" ]; then
  echo 'Authentication required. Please visit the URL to log in:' >&2
  echo 'error: authentication failed or timed out' >&2
  echo '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}}'
  exit 1
fi
C=c3b66b04
echo '{"event":"init","conversation_id":"'$C'","init":{"cwd":"'"$PWD"'","tools":["run_command","view_file","write_to_file","mcp_mesimot_task_list"],"permission_mode":"request-review","model":"gemini-4-hydrogen-low"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":0,"state":"DONE","step_type":"user_input"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":1,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.07,"tool_info":{"name":"run_command","parameters":{"CommandLine":"mesimot task list"},"output":"[]\r\n"}}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":2,"state":"DONE","step_type":"tool","tool_name":"mcp_mesimot_task_list","tool_info":{"name":"mcp_mesimot_task_list","parameters":{"open":true},"output":"[]"}}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"סיימ"}}'
echo '{"event":"step_update","step_update":{"conversation_id":"'$C'","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"תי\n","usage":{"input_tokens":10302,"output_tokens":582,"thinking_tokens":551,"cache_read_tokens":8113,"total_tokens":10884}}}'
echo '{"event":"result","result":{"conversation_id":"'$C'","status":"SUCCESS","response":"סיימתי\n","duration_seconds":6.88,"num_turns":1,"usage":{"input_tokens":10418,"output_tokens":589,"thinking_tokens":551,"cache_read_tokens":8113,"total_tokens":11007},"denied_actions":["command(ls)"]}}'
