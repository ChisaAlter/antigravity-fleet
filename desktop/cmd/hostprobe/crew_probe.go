package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"agy-captain-desktop/internal/dshrpc"
)

type crewParentScan struct {
	DispatchCall       bool
	DispatchResult     bool
	DispatchResultErr  bool
	DispatchResultText string
	SettlementSeq      int
	SettlementText     string
	FollowupSeq        int
	FollowupText       string
	EventCount         int
}

func scanCrewParentEvents(records []dshrpc.SessionHistoryRecord) crewParentScan {
	scan := crewParentScan{EventCount: len(records)}
	ordered := append([]dshrpc.SessionHistoryRecord(nil), records...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Event.Seq < ordered[j].Event.Seq })
	dispatchCallID := ""
	for _, record := range ordered {
		if record.Type != "event" {
			continue
		}
		event := record.Event
		switch event.Type {
		case "tool/call":
			var payload struct {
				CallID string `json:"callId"`
				Name   string `json:"name"`
			}
			if json.Unmarshal(event.Data, &payload) == nil && payload.Name == "crew_dispatch" {
				scan.DispatchCall = true
				if dispatchCallID == "" {
					dispatchCallID = payload.CallID
				}
			}
		case "tool/result":
			var payload struct {
				Message struct {
					ToolCallID string             `json:"toolCallId"`
					IsError    bool               `json:"isError"`
					Content    []wireContentBlock `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal(event.Data, &payload) != nil || payload.Message.ToolCallID == "" {
				continue
			}
			if dispatchCallID != "" && payload.Message.ToolCallID == dispatchCallID {
				scan.DispatchResult = true
				scan.DispatchResultErr = payload.Message.IsError
				scan.DispatchResultText = strings.TrimSpace(joinTextBlocks(payload.Message.Content))
			}
		case "user/message":
			var payload struct {
				Source struct {
					Kind       string `json:"kind"`
					StopReason string `json:"stopReason"`
				} `json:"source"`
				Content []wireContentBlock `json:"content"`
			}
			if json.Unmarshal(event.Data, &payload) == nil && payload.Source.Kind == "subagent-settled" {
				scan.SettlementSeq = event.Seq
				scan.SettlementText = strings.TrimSpace(joinTextBlocks(payload.Content))
			}
		case "assistant/message":
			if scan.SettlementSeq > 0 && event.Seq > scan.SettlementSeq && scan.FollowupSeq == 0 {
				if text := assistantMessageText(event.Data); text != "" {
					scan.FollowupSeq = event.Seq
					scan.FollowupText = text
				}
			}
		}
	}
	return scan
}

func readSessionEvents(client *dshrpc.Client, address dshrpc.SessionAddress, maxMessages int) (*dshrpc.SessionEventsPage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	page, err := client.SessionEvents(ctx, dshrpc.SessionPageRequest{Address: address, MaxMessages: maxMessages})
	cancel()
	return page, err
}

func latestCrewMember(captain *captainView) *crewMemberView {
	if captain == nil || len(captain.Crew) == 0 {
		return nil
	}
	return &captain.Crew[len(captain.Crew)-1]
}

// probeCrewLoop drives the real captain loop: the captain model invokes
// crew_dispatch, an in-process spawn child performs a tiny real model task,
// the native parent-delivery settlement notice re-enters the captain log, and
// the captain starts a follow-up assistant turn after that notice.
func probeCrewLoop(client *dshrpc.Client, captainID, sessionID string) error {
	if captainID == "" || sessionID == "" {
		return fmt.Errorf("crew probe requires a captain bound to a created session")
	}

	prompt := fmt.Sprintf(`Use the crew_dispatch tool exactly once now. Arguments:
role: "probe-crew"
brief: "Your whole final answer must be exactly: crew-ok"
name: "probe-crew"
delivery: "parent"
captainId: %q
Do not use any other tool before crew_dispatch. After the tool returns, reply exactly: dispatched`, captainID)
	promptCtx, promptCancel := context.WithTimeout(context.Background(), 20*time.Second)
	err := client.PromptSession(promptCtx, dshrpc.SessionPromptRequest{
		RequestID: probeRequestID(),
		SessionID: sessionID,
		Mode:      "queue",
		Content:   []dshrpc.PromptContentPart{{Type: "text", Text: prompt}},
	})
	promptCancel()
	if err != nil {
		return fmt.Errorf("rpc session/prompt crew probe failed: %w", err)
	}
	fmt.Printf("hostprobe: rpc session/prompt accepted crew_probe=true captain_id=%s\n", captainID)

	deadline := time.Now().Add(180 * time.Second)
	var scan crewParentScan
	var member *crewMemberView
	var crewState string
	for time.Now().Before(deadline) {
		page, err := readSessionEvents(client, dshrpc.SessionAddress{Kind: "session", SessionID: sessionID}, 240)
		if err == nil {
			scan = scanCrewParentEvents(page.Records)
		}
		list, listErr := readCaptains(client)
		if listErr == nil {
			member = latestCrewMember(findCaptain(list, captainID))
			if member != nil {
				crewState = member.State
			}
		}
		if scan.DispatchResultErr {
			return fmt.Errorf("crew_dispatch tool result failed: %s", clipLog(scan.DispatchResultText, 240))
		}
		if scan.DispatchResult && scan.SettlementSeq > 0 && scan.FollowupSeq > scan.SettlementSeq && crewState == "completed" {
			break
		}
		time.Sleep(1200 * time.Millisecond)
	}
	if !scan.DispatchCall {
		return fmt.Errorf("captain did not call crew_dispatch within %s", 180*time.Second)
	}
	if !scan.DispatchResult {
		return fmt.Errorf("crew_dispatch call did not produce a successful tool result")
	}
	if scan.SettlementSeq == 0 {
		return fmt.Errorf("no subagent-settled completion notice entered the captain log (crew_state=%q)", crewState)
	}
	if scan.FollowupSeq <= scan.SettlementSeq {
		return fmt.Errorf("captain received subagent settlement at seq=%d but produced no assistant follow-up", scan.SettlementSeq)
	}
	if crewState != "completed" {
		return fmt.Errorf("captain registry crew state=%q, want completed", crewState)
	}
	if member == nil || member.SessionID == "" {
		return fmt.Errorf("captain registry did not retain the crew child session id")
	}

	childPage, err := readSessionEvents(client, dshrpc.SessionAddress{
		Kind:            "subagent",
		ParentSessionID: sessionID,
		ChildSessionID:  member.SessionID,
		Mode:            "continuable",
	}, 120)
	if err != nil {
		return fmt.Errorf("read child subagent events: %w", err)
	}
	childOutput := latestAssistantText(childPage.Records)
	if childOutput == "" {
		return fmt.Errorf("crew child %s produced no assistant output", member.SessionID)
	}
	if !strings.Contains(strings.ToLower(childOutput), "crew-ok") {
		return fmt.Errorf("crew child output did not contain controlled marker crew-ok: %q", clipLog(childOutput, 160))
	}

	listCtx, listCancel := context.WithTimeout(context.Background(), 20*time.Second)
	sessions, err := client.ListSessions(listCtx)
	listCancel()
	if err != nil {
		return fmt.Errorf("rpc session/list after crew completion failed: %w", err)
	}
	childItem := findSessionItem(sessions.Items, member.SessionID)
	if childItem == nil {
		return fmt.Errorf("crew child session %s missing from session/list", member.SessionID)
	}
	if childItem.ParentSessionID != sessionID || childItem.Origin != "subagent" {
		return fmt.Errorf("crew child session metadata parent=%q origin=%q, want parent=%q origin=subagent",
			childItem.ParentSessionID, childItem.Origin, sessionID)
	}

	reports, err := readCaptainReports(client)
	if err != nil {
		return err
	}
	completionReports := 0
	for _, report := range reports.Reports {
		if report.CaptainID == captainID && report.State == "final" && strings.Contains(report.Summary, "probe-crew") {
			completionReports++
		}
	}
	fmt.Printf("hostprobe: crew dispatch ok tool_result=%q child_session=%s child_output=%q\n",
		clipLog(scan.DispatchResultText, 160), member.SessionID, clipLog(childOutput, 160))
	fmt.Printf("hostprobe: crew child session ok parent=%s origin=%s running=%t\n",
		childItem.ParentSessionID, childItem.Origin, childItem.Running)
	fmt.Printf("hostprobe: crew completion ok settlement_seq=%d captain_followup_seq=%d followup_text=%q\n",
		scan.SettlementSeq, scan.FollowupSeq, clipLog(scan.FollowupText, 160))
	fmt.Printf("hostprobe: crew registry ok state=%s completion_reports=%d\n", crewState, completionReports)
	if completionReports == 0 {
		return fmt.Errorf("captain registry has no final completion report for probe-crew")
	}
	return nil
}
