// Binary `vantaloom-plugin-task-manager` (`builtin.task-manager`, L72; was the resource watchdog of L50 / L51): this
// machine's task manager — every process Vantaloom runs (conversations' agents, commands and terminals, the kernel,
// plugin processes, the pty daemon, Chromium, MCP servers), the whole machine, plugins and their GC, insight, and
// the relief actions — with the watchdog as its sub-function (a conversation whose processes stay over a threshold
// is marked). Woken at boot and kept awake by a lease; runs at the highest scheduling priority it may take so it keeps
// sampling when the machine is loaded.
package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"vantaloom.dev/plugins/task-manager/service"
	"vantaloom.dev/proto/gen/vantaloom/resources/v1/resourcesv1connect"
	"vantaloom.dev/sdk/go/plugin"
	"vantaloom.dev/sdk/go/proc"
	"vantaloom.dev/sdk/go/procstat"
	"vantaloom.dev/sdk/go/transport"
)

func main() {
	plugin.Run("builtin.task-manager", func(env plugin.RuntimeEnv, scope *plugin.Scope, mux *http.ServeMux) error {
		actualPrio, prioErr := proc.RaiseOwnPriority()
		prioNote := ""
		if prioErr != nil {
			prioNote = prioErr.Error()
			log.Printf("[task-manager] scheduling priority %s (not raised: %v)", actualPrio, prioErr)
		} else {
			log.Printf("[task-manager] scheduling priority %s", actualPrio)
		}
		svc, err := service.New(service.Options{
			DataDir:    env.DataDir,
			NodeID:     env.EffectiveNodeID(),
			Owners:     service.KernelOwners(env),
			Sampler:    procstat.New(),
			Kernel:     env.KernelProcessClient(),
			Priorities: service.OSPriorities(),
			// The kernel starts every plugin: this one's parent is the kernel.
			KernelPID:              os.Getppid(),
			SelfID:                 env.PluginID,
			ReleaseSettle:          300 * time.Millisecond,
			SchedulingPriority:     actualPrio,
			SchedulingPriorityNote: prioNote,
		})
		if err != nil {
			return err
		}
		pub := plugin.NewTopicPublisher(env, service.AlertsTopic, svc.AlertsPayload)
		scope.OnDispose(pub.Close)
		svc.SetMarker(pub)
		pub.Mark()
		scope.OnDispose(env.AcquireLeaseContext(scope.Context(), "task manager watchdog"))
		scope.Go("task-manager.loop", svc.Run)

		opts := transport.DefaultHandlerOptions()
		path, h := resourcesv1connect.NewResourceWatchdogServiceHandler(svc, opts...)
		mux.Handle(path, h)
		tmPath, tmHandler := resourcesv1connect.NewTaskManagerServiceHandler(svc, opts...)
		mux.Handle(tmPath, tmHandler)
		return nil
	})
}
