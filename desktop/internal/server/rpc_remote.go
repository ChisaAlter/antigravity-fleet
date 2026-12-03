package server

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"agy-captain-desktop/internal/remote"
)

func requireLocalSession(ctx context.Context, action string) *RPCError {
	if isRemoteSession(ctx) {
		return &RPCError{
			Code:    "FORBIDDEN",
			Message: "出于安全限制，仅允许在电脑本机执行" + action,
		}
	}
	return nil
}

func (s *Server) rpcRemoteStatus(ctx context.Context) (any, *RPCError) {
	status := s.RemoteStatus()
	if isRemoteSession(ctx) {
		status.ActivePairing = nil
	}
	return status, nil
}

func (s *Server) rpcRemoteUpdateConfig(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if err := requireLocalSession(ctx, "修改远程中继配置"); err != nil {
		return nil, err
	}
	if s.remoteMgr == nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "远程管理器未初始化"}
	}
	var p struct {
		Enabled              *bool   `json:"enabled"`
		RelayURL             *string `json:"relayUrl"`
		HostName             *string `json:"hostName"`
		CloseToTray          *bool   `json:"closeToTray"`
		KeepAwakeWhileActive *bool   `json:"keepAwakeWhileActive"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	status, err := s.remoteMgr.UpdateConfig(func(cfg *remote.Config) error {
		if p.Enabled != nil {
			cfg.Enabled = *p.Enabled
		}
		if p.RelayURL != nil {
			cfg.RelayURL = *p.RelayURL
		}
		if p.HostName != nil {
			cfg.HostName = *p.HostName
		}
		if p.CloseToTray != nil {
			cfg.CloseToTray = *p.CloseToTray
		}
		if p.KeepAwakeWhileActive != nil {
			cfg.KeepAwakeWhileActive = *p.KeepAwakeWhileActive
		}
		return nil
	})
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
	}
	s.SyncTaskbar()
	return status, nil
}

func (s *Server) rpcRemoteStartPairing(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if err := requireLocalSession(ctx, "发起扫码配对"); err != nil {
		return nil, err
	}
	if s.remoteMgr == nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "远程管理器未初始化"}
	}
	var p struct {
		TTLSeconds int `json:"ttlSeconds"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	ttl := remote.DefaultPairingTTL
	if p.TTLSeconds >= 30 && p.TTLSeconds <= 600 {
		ttl = time.Duration(p.TTLSeconds) * time.Second
	}
	info, err := s.remoteMgr.StartPairing(ttl)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	return info, nil
}

func (s *Server) rpcRemoteCancelPairing(ctx context.Context) (any, *RPCError) {
	if err := requireLocalSession(ctx, "取消扫码配对"); err != nil {
		return nil, err
	}
	if s.remoteMgr != nil {
		s.remoteMgr.CancelPairing()
	}
	return map[string]any{"canceled": true}, nil
}

func (s *Server) rpcRemoteApprovePairing(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if err := requireLocalSession(ctx, "确认配对设备"); err != nil {
		return nil, err
	}
	if s.remoteMgr == nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "远程管理器未初始化"}
	}
	var p struct {
		PairID     string `json:"pairId"`
		DeviceName string `json:"deviceName"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	dev, err := s.remoteMgr.ApprovePairing(p.PairID, p.DeviceName)
	if err != nil {
		return nil, &RPCError{Code: "INVALID_STATE", Message: err.Error()}
	}
	return map[string]any{"approved": true, "device": dev}, nil
}

func (s *Server) rpcRemoteRejectPairing(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if err := requireLocalSession(ctx, "拒绝配对设备"); err != nil {
		return nil, err
	}
	if s.remoteMgr == nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "远程管理器未初始化"}
	}
	var p struct {
		PairID string `json:"pairId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	return map[string]any{"rejected": s.remoteMgr.RejectPairing(p.PairID)}, nil
}

func (s *Server) rpcRemoteListDevices() (any, *RPCError) {
	status := s.RemoteStatus()
	return map[string]any{
		"devices":         status.Devices,
		"onlineDeviceIds": status.OnlineDeviceIDs,
	}, nil
}

func (s *Server) rpcRemoteRevokeDevice(rawParams json.RawMessage) (any, *RPCError) {
	if s.remoteMgr == nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "远程管理器未初始化"}
	}
	var p struct {
		DeviceID string `json:"deviceId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	devID := strings.TrimSpace(p.DeviceID)
	if devID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "deviceId 不能为空"}
	}
	return map[string]any{
		"revoked":  s.remoteMgr.RevokeDevice(devID),
		"deviceId": devID,
	}, nil
}

func (s *Server) rpcAssetGetAvatar(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Avatar string `json:"avatar"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	asset, rpcErr := s.getAvatarAssetData(p.Avatar)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return asset, nil
}

func (s *Server) rpcHostBrowseDir(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	res, rpcErr := browseHostDirectories(s.store, p.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return res, nil
}
