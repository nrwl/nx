//! `JsRunningTask`: JS's `RunningTask` for a continuous task, which
//! `startContinuousTask` resolves to. It lives on the JS thread, and hears its
//! task's output and exit from the orchestrator thread.

use std::cell::Cell;

use tokio::sync::mpsc::WeakUnboundedSender;

use super::*;

#[cfg(test)]
mod tests;

type ExitCallback<C> = Box<dyn FnOnce(&C, i32, &str) -> Result<()>>;
type OutputCallback<C> = Rc<dyn Fn(&C, &str, bool) -> Result<()>>;

/// What a handle keeps, as JS's `RunningTask` classes do. `C` is what its
/// callbacks are called with: the env, or nothing in tests.
struct Handle<C> {
    exit: RefCell<Option<(i32, String)>>,
    exit_callbacks: RefCell<Vec<ExitCallback<C>>>,
    output_callbacks: RefCell<Vec<OutputCallback<C>>>,
    /// The output so far, until the turn after it is returned: each callback
    /// that subscribes by then hears all of it
    early_output: RefCell<Option<Vec<(String, bool)>>>,
    /// The orchestrator thread sends no more output: after the exit when a
    /// `readyWhen` match left commands
    closed: Cell<bool>,
    /// Whether the orchestrator thread sends the task's output
    watch: Box<dyn Fn(bool)>,
}

impl<C> Handle<C> {
    fn new(watch: impl Fn(bool) + 'static) -> Self {
        Self {
            exit: RefCell::default(),
            exit_callbacks: RefCell::default(),
            output_callbacks: RefCell::default(),
            early_output: RefCell::new(Some(vec![])),
            closed: Cell::new(false),
            watch: Box::new(watch),
        }
    }

    /// Settles once, so a late callback hears the exit too. Until the turn
    /// after it is returned, an exit waits for its callbacks to hear the output.
    fn on_exit(&self, ctx: &C, cb: ExitCallback<C>) -> Result<()> {
        let exit = self.exit.borrow().clone();
        match exit {
            Some((code, output)) if self.early_output.borrow().is_none() => cb(ctx, code, &output),
            _ => {
                self.exit_callbacks.borrow_mut().push(cb);
                Ok(())
            }
        }
    }

    fn on_output(&self, ctx: &C, cb: OutputCallback<C>) -> Result<()> {
        self.output_callbacks.borrow_mut().push(Rc::clone(&cb));
        let early = self.early_output.borrow().clone();
        match early {
            Some(early) => {
                for (output, is_command_header) in &early {
                    cb(ctx, output, *is_command_header)?;
                }
            }
            None if self.output_callbacks.borrow().len() == 1 => self.set_watching(true),
            None => {}
        }
        Ok(())
    }

    fn output(&self, ctx: &C, output: &str, is_command_header: bool) -> Result<()> {
        if let Some(early) = &mut *self.early_output.borrow_mut() {
            early.push((output.to_string(), is_command_header));
        }
        let callbacks = self.output_callbacks.borrow().clone();
        for cb in callbacks {
            cb(ctx, output, is_command_header)?;
        }
        Ok(())
    }

    fn exited(&self, ctx: &C, code: i32, terminal_output: &str) -> Result<()> {
        if self.has_exited() {
            return Ok(());
        }
        *self.exit.borrow_mut() = Some((code, terminal_output.to_string()));
        if self.early_output.borrow().is_none() {
            self.notify_exit(ctx)?;
        }
        Ok(())
    }

    fn has_exited(&self) -> bool {
        self.exit.borrow().is_some()
    }

    /// The turn after it was returned: its output stops unless something
    /// subscribed, and an exit held until then is heard
    fn turn_ended(&self, ctx: &C) -> Result<()> {
        self.early_output.borrow_mut().take();
        if self.output_callbacks.borrow().is_empty() {
            self.set_watching(false);
        }
        self.notify_exit(ctx)
    }

    /// For a handle that is handed no output: its exit is heard at once
    fn hold_no_output(&self) {
        self.early_output.borrow_mut().take();
    }

    /// Once the orchestrator thread sends no more output
    fn close(&self) {
        self.closed.set(true);
    }

    fn notify_exit(&self, ctx: &C) -> Result<()> {
        let Some((code, output)) = self.exit.borrow().clone() else {
            return Ok(());
        };
        let callbacks = std::mem::take(&mut *self.exit_callbacks.borrow_mut());
        for cb in callbacks {
            cb(ctx, code, &output)?;
        }
        Ok(())
    }

    fn set_watching(&self, watch: bool) {
        if !self.closed.get() {
            (self.watch)(watch);
        }
    }
}

enum Kind {
    /// The orchestrator thread runs it
    Running,
    /// Another Nx process runs it, and the orchestrator thread watches it.
    /// Holds the jobs open until it exits or is killed, so a kill after
    /// `dispose` still detaches it.
    Shared(Rc<RefCell<Option<mpsc::UnboundedSender<Job>>>>),
    /// It did not start, for the reason in this output
    NotStarted(String),
}

#[napi(js_name = "RunningTask")]
pub struct JsRunningTask {
    task_id: String,
    /// Weak, so a handle JS keeps does not keep the orchestrator thread alive
    jobs: Option<WeakUnboundedSender<Job>>,
    kind: Kind,
    handle: Rc<Handle<Env>>,
}

impl JsRunningTask {
    /// Starts the task, and resolves to its handle
    pub(super) fn start<'env>(
        jobs: Option<&mpsc::UnboundedSender<Job>>,
        env: &'env Env,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, JsRunningTask>> {
        let weak = jobs.map(mpsc::UnboundedSender::downgrade);
        // Before the start: its output and exit can come before the start resolves
        let handle = Rc::new(Handle::new(watcher(weak.clone(), task_id.clone())));
        let on_event = events(env, &handle)?;
        let id = task_id.clone();
        queue_job(
            jobs,
            env,
            move |o| {
                async move {
                    let idx = o.task_idx(&id)?;
                    let js_handle = Rc::new(TsfnJsHandle(on_event));
                    o.start_continuous_task(idx, group_id as usize, Some(js_handle))
                        .await
                }
                .boxed_local()
            },
            move |env, outcome| {
                let kind = match outcome.map_err(|e| rejection(env, e))? {
                    super::super::StartOutcome::Started => Kind::Running,
                    super::super::StartOutcome::Shared => Kind::Shared(Rc::new(RefCell::new(
                        weak.as_ref().and_then(WeakUnboundedSender::upgrade),
                    ))),
                    super::super::StartOutcome::Noop(output) => Kind::NotStarted(output),
                };
                let task = JsRunningTask {
                    task_id,
                    jobs: weak,
                    kind,
                    handle,
                };
                task.returned(env)?;
                Ok(task)
            },
        )
    }

    fn returned(&self, env: &Env) -> Result<()> {
        let handle = Rc::clone(&self.handle);
        match &self.kind {
            Kind::Running => {
                next_turn(env, {
                    let handle = Rc::clone(&handle);
                    move |env| handle.turn_ended(env)
                })?;
                // Commands a `readyWhen` match leaves running print past the exit
                self.when_exit_handled(env, move |_| {
                    handle.close();
                    Ok(())
                })
            }
            Kind::Shared(jobs) => {
                handle.hold_no_output();
                let jobs = Rc::clone(jobs);
                // The thread runs until it stops watching, so a call it drops ended too
                self.when_exit_handled(env, move |env| {
                    jobs.take();
                    handle.exited(env, 0, "")
                })
            }
            Kind::NotStarted(output) => {
                handle.hold_no_output();
                handle.exited(env, 1, output)
            }
        }
    }

    /// Calls `then` once the orchestrator thread handled the task's exit, or stopped
    fn when_exit_handled(
        &self,
        env: &Env,
        then: impl FnOnce(&Env) -> Result<()> + 'static,
    ) -> Result<()> {
        let id = self.task_id.clone();
        queue_job(
            self.jobs().as_ref(),
            env,
            move |o| {
                async move {
                    let idx = o.task_idx(&id)?;
                    o.continuous_task_exit_handled(idx).await;
                    Ok(())
                }
                .boxed_local()
            },
            move |env, _| then(env),
        )?;
        Ok(())
    }

    fn jobs(&self) -> Option<mpsc::UnboundedSender<Job>> {
        self.jobs.as_ref().and_then(WeakUnboundedSender::upgrade)
    }
}

#[napi]
impl JsRunningTask {
    #[napi(ts_return_type = "Promise<{ code: number; terminalOutput: string }>")]
    pub fn get_results<'env>(&self, env: &'env Env) -> Result<Unknown<'env>> {
        if self.shared() {
            let error = Error::from_reason("Results cannot be retrieved from a shared task");
            return PromiseRaw::<()>::reject(env, error)?.into_unknown(env);
        }
        let handle = Rc::clone(&self.handle);
        let executor =
            env.create_function_from_closure::<Unknown, (), _>("getResults", move |ctx| {
                let resolve = ctx
                    .first_arg::<Function<ContinuousExit, Unknown<'static>>>()?
                    .create_ref()?;
                handle.on_exit(
                    ctx.env,
                    Box::new(move |env, code, terminal_output| {
                        resolve.borrow_back(env)?.call(ContinuousExit {
                            code,
                            terminal_output: terminal_output.to_string(),
                        })?;
                        Ok(())
                    }),
                )
            })?;
        let promise: Function<Function<Unknown, ()>, Unknown> =
            env.get_global()?.get_named_property("Promise")?;
        promise.new_instance(executor)
    }

    #[napi(ts_args_type = "cb: (code: number, terminalOutput: string) => void")]
    pub fn on_exit(
        &self,
        env: &Env,
        cb: Function<FnArgs<(i32, String)>, Unknown<'static>>,
    ) -> Result<()> {
        let cb = cb.create_ref()?;
        self.handle.on_exit(
            env,
            Box::new(move |env, code, terminal_output| {
                cb.borrow_back(env)?
                    .call((code, terminal_output.to_string()).into())?;
                Ok(())
            }),
        )
    }

    #[napi(ts_args_type = "cb: (output: string, isCommandHeader?: boolean) => void")]
    pub fn on_output(
        &self,
        env: &Env,
        cb: Function<FnArgs<(String, bool)>, Unknown<'static>>,
    ) -> Result<()> {
        match &self.kind {
            // As `NoopChildProcess`: its output, at once
            Kind::NotStarted(output) => {
                cb.call((output.clone(), false).into())?;
                return Ok(());
            }
            // Its output prints in the process that runs it
            Kind::Shared(_) => return Ok(()),
            Kind::Running => {}
        }
        let cb = cb.create_ref()?;
        self.handle.on_output(
            env,
            Rc::new(move |env, output, is_command_header| {
                cb.borrow_back(env)?
                    .call((output.to_string(), is_command_header).into())?;
                Ok(())
            }),
        )
    }

    #[napi(ts_args_type = "signal?: NodeJS.Signals | number")]
    pub fn kill<'env>(
        &self,
        env: &'env Env,
        signal: Option<Either<String, i32>>,
    ) -> Result<PromiseRaw<'env, ()>> {
        let id = self.task_id.clone();
        let kill = move |o: Rc<Orchestrator>| {
            async move {
                let idx = o.task_idx(&id)?;
                o.kill_continuous_task(idx, signal.as_ref()).await;
                Ok(())
            }
            .boxed_local()
        };
        match &self.kind {
            Kind::NotStarted(_) => PromiseRaw::resolve(env, ()),
            // The owner keeps running it: detached, it has exited for this handle
            Kind::Shared(_) if self.handle.has_exited() => PromiseRaw::resolve(env, ()),
            Kind::Shared(jobs) => {
                // Before the exit callbacks, as one that throws ends this call
                let detached = queue_job(jobs.take().as_ref(), env, kill, |_, _| Ok(()))?;
                self.handle.exited(env, 0, "")?;
                Ok(detached)
            }
            Kind::Running => {
                let handle = Rc::clone(&self.handle);
                queue_job(self.jobs().as_ref(), env, kill, move |env, killed| {
                    match killed {
                        // Once its exit is handled the run may stop, rejecting this call
                        Err(_) if handle.has_exited() => Ok(()),
                        killed => killed.map_err(|e| rejection(env, e)),
                    }
                })
            }
        }
    }

    /// Another Nx process runs it, so disposal does not wait for its exit
    #[napi(getter)]
    pub fn shared(&self) -> bool {
        matches!(self.kind, Kind::Shared(_))
    }
}

/// The function the orchestrator thread hands the task's output and exit to
fn events(env: &Env, handle: &Rc<Handle<Env>>) -> Result<ContinuousEventFn> {
    let handle = Rc::clone(handle);
    env.create_function_from_closure::<ContinuousEvent, (), _>("onEvent", move |ctx| {
        let event: ContinuousEvent = ctx.first_arg()?;
        match event.exit {
            Some(exit) => handle.exited(ctx.env, exit.code, &exit.terminal_output),
            None => handle.output(
                ctx.env,
                &event.output.unwrap_or_default(),
                event.is_command_header.unwrap_or(false),
            ),
        }
    })?
    .build_threadsafe_function::<ContinuousEvent>()
    .callee_handled::<false>()
    .weak::<true>()
    .build()
}

/// Tells the orchestrator thread whether the handle reads its task's output;
/// blocking, so a subscribe misses nothing printed after it
fn watcher(jobs: Option<WeakUnboundedSender<Job>>, task_id: String) -> impl Fn(bool) {
    move |watch| {
        let id = task_id.clone();
        let jobs = jobs.as_ref().and_then(WeakUnboundedSender::upgrade);
        // Disposed: the task was killed and its output is gone
        let _ = queue_job_blocking(jobs.as_ref(), move |o| {
            if let Ok(idx) = o.task_idx(&id) {
                o.want_continuous_output(idx, watch);
            }
        });
    }
}

/// Calls `f` in the next turn of the event loop, as `setImmediate` does
fn next_turn(env: &Env, f: impl FnOnce(&Env) -> Result<()> + 'static) -> Result<()> {
    let f = Cell::new(Some(f));
    let callback = env.create_function_from_closure::<(), (), _>("nextTurn", move |ctx| {
        f.take().map_or(Ok(()), |f| f(ctx.env))
    })?;
    let set_immediate: Function<Function<(), ()>, Unknown> =
        env.get_global()?.get_named_property("setImmediate")?;
    set_immediate.call(callback)?;
    Ok(())
}
