package service

import (
	"context"
	"sort"
	"strings"

	"connectrpc.com/connect"

	kernelv1 "vantaloom.dev/proto/gen/vantaloom/kernel/v1"
	"vantaloom.dev/proto/gen/vantaloom/kernel/v1/kernelv1connect"
	"vantaloom.dev/proto/gen/vantaloom/resources/v1/resourcesv1connect"
	"vantaloom.dev/sdk/go/plugin"
)

// OwnerCapabilityPrefix: a plugin that runs processes for conversations provides `resources.processes.<plugin>`.
const OwnerCapabilityPrefix = "resources.processes."

// Owner is one plugin that reports processes it owns.
type Owner struct {
	Capability string
	PluginID   string
}

// Owners finds the owners and reaches them (the kernel in production, fakes in tests).
type Owners interface {
	// List lists the owners; withSleeping also lists the ones the kernel has put to sleep (asking one wakes it).
	List(ctx context.Context, withSleeping bool) ([]Owner, error)
	Client(capability string) resourcesv1connect.ProcessOwnerServiceClient
}

// kernelOwners lists the owners among the kernel's plugins. The watchdog's own passes ask only running owners (a pass
// every few seconds must not keep a sleeping plugin awake); a person looking at a conversation's details asks all of
// them — the terminal plugin can sleep while the pty daemon's terminals run on.
type kernelOwners struct {
	env    plugin.RuntimeEnv
	kernel kernelv1connect.KernelTransportServiceClient
}

func KernelOwners(env plugin.RuntimeEnv) Owners {
	return kernelOwners{env: env, kernel: env.KernelTransportClient()}
}

func (k kernelOwners) List(ctx context.Context, withSleeping bool) ([]Owner, error) {
	res, err := k.kernel.ListPlugins(ctx, connect.NewRequest(&kernelv1.ListPluginsRequest{}))
	if err != nil {
		return nil, err
	}
	var out []Owner
	for _, p := range res.Msg.GetPlugins() {
		state := p.GetRuntimeState()
		if !p.GetEnabled() || p.GetSupersededBy() != "" || state == kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_CIRCUIT_OPEN {
			continue
		}
		if !withSleeping && state != kernelv1.PluginRuntimeState_PLUGIN_RUNTIME_STATE_ACTIVE {
			continue
		}
		for _, c := range p.GetProvides() {
			if strings.HasPrefix(c, OwnerCapabilityPrefix) {
				out = append(out, Owner{Capability: c, PluginID: p.GetPluginId()})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Capability < out[j].Capability })
	return out, nil
}

func (k kernelOwners) Client(capability string) resourcesv1connect.ProcessOwnerServiceClient {
	return resourcesv1connect.NewProcessOwnerServiceClient(k.env.CapabilityClient(capability), k.env.KernelURL)
}
