package main

import (
	"context"
	"fmt"
	"time"

	"agy-captain-desktop/internal/dshrpc"
)

// Wire views of the dsh-captain RPC projection. They mirror the plugin's
// CaptainView / CaptainReportRecord JSON shape.

type captainView struct {
	ID            string           `json:"id"`
	Name          string           `json:"name"`
	HostSessionID string           `json:"hostSessionId"`
	CreatedAt     string           `json:"createdAt"`
	Reports       int              `json:"reports"`
	Crew          []crewMemberView `json:"crew"`
}

type crewMemberView struct {
	ID        string `json:"id"`
	Role      string `json:"role"`
	State     string `json:"state"`
	SessionID string `json:"sessionId"`
	Name      string `json:"name"`
	Delivery  string `json:"delivery"`
	UpdatedAt string `json:"updatedAt"`
	Summary   string `json:"summary"`
}

type captainListResult struct {
	Captains []captainView `json:"captains"`
}

type captainReportRecord struct {
	ID        string `json:"id"`
	CaptainID string `json:"captainId"`
	State     string `json:"state"`
	Summary   string `json:"summary"`
	At        string `json:"at"`
}

type captainReportsResult struct {
	Reports []captainReportRecord `json:"reports"`
}

// probeCaptain exercises the dsh-captain plugin RPC surface end to end:
// captain/create (optionally bound to a real host session), captain/list
// reflecting the mutation, and captain/reports. Pure RPC traffic — no model
// invocation anywhere.
func probeCaptain(client *dshrpc.Client, hostSessionID string) (captainView, error) {
	createArgs := map[string]any{"name": "probe-captain"}
	if hostSessionID != "" {
		createArgs["hostSessionId"] = hostSessionID
	}
	createCtx, createCancel := context.WithTimeout(context.Background(), 20*time.Second)
	var created captainView
	err := client.Call(createCtx, "captain/create", createArgs, &created)
	createCancel()
	if err != nil {
		return captainView{}, fmt.Errorf("rpc captain/create failed: %w", err)
	}
	if created.ID == "" {
		return captainView{}, fmt.Errorf("rpc captain/create returned an empty captain id")
	}
	if created.Name != "probe-captain" {
		return captainView{}, fmt.Errorf("rpc captain/create echoed unexpected name %q", created.Name)
	}
	if hostSessionID != "" && created.HostSessionID != hostSessionID {
		return captainView{}, fmt.Errorf("rpc captain/create echoed host session %q, want %q", created.HostSessionID, hostSessionID)
	}
	fmt.Printf("hostprobe: rpc captain/create ok captain_id=%s host_session_id=%s crew=%d reports=%d\n",
		created.ID, created.HostSessionID, len(created.Crew), created.Reports)

	list, err := readCaptains(client)
	if err != nil {
		return captainView{}, err
	}
	present := false
	for _, captain := range list.Captains {
		if captain.ID == created.ID {
			present = true
			break
		}
	}
	if !present {
		return captainView{}, fmt.Errorf("rpc captain/list missing the created captain %s (captains=%d)", created.ID, len(list.Captains))
	}
	fmt.Printf("hostprobe: rpc captain/list ok captains=%d created_present=%t\n", len(list.Captains), present)

	reports, err := readCaptainReports(client)
	if err != nil {
		return captainView{}, err
	}
	fmt.Printf("hostprobe: rpc captain/reports ok reports=%d\n", len(reports.Reports))
	return created, nil
}

func readCaptains(client *dshrpc.Client) (captainListResult, error) {
	listCtx, listCancel := context.WithTimeout(context.Background(), 20*time.Second)
	var list captainListResult
	err := client.Call(listCtx, "captain/list", map[string]any{}, &list)
	listCancel()
	if err != nil {
		return captainListResult{}, fmt.Errorf("rpc captain/list failed: %w", err)
	}
	return list, nil
}

func readCaptainReports(client *dshrpc.Client) (captainReportsResult, error) {
	reportsCtx, reportsCancel := context.WithTimeout(context.Background(), 20*time.Second)
	var reports captainReportsResult
	err := client.Call(reportsCtx, "captain/reports", map[string]any{}, &reports)
	reportsCancel()
	if err != nil {
		return captainReportsResult{}, fmt.Errorf("rpc captain/reports failed: %w", err)
	}
	return reports, nil
}

func findCaptain(list captainListResult, captainID string) *captainView {
	for i := range list.Captains {
		if list.Captains[i].ID == captainID {
			return &list.Captains[i]
		}
	}
	return nil
}
