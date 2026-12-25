use super::*;

type Heard = Rc<RefCell<Vec<String>>>;

fn handle() -> (Handle<()>, Rc<RefCell<Vec<bool>>>) {
    let watched = Rc::new(RefCell::new(vec![]));
    let record = Rc::clone(&watched);
    let handle = Handle::new(move |watch| record.borrow_mut().push(watch));
    (handle, watched)
}

fn on_exit(handle: &Handle<()>, heard: &Heard) {
    let heard = Rc::clone(heard);
    let cb = Box::new(move |_: &(), code, output: &str| {
        heard.borrow_mut().push(format!("exit {code} {output}"));
        Ok(())
    });
    handle.on_exit(&(), cb).unwrap();
}

fn on_output(handle: &Handle<()>, heard: &Heard) {
    let heard = Rc::clone(heard);
    let cb = Rc::new(move |_: &(), output: &str, is_command_header: bool| {
        let header = if is_command_header { " (header)" } else { "" };
        heard.borrow_mut().push(format!("output {output}{header}"));
        Ok(())
    });
    handle.on_output(&(), cb).unwrap();
}

#[test]
fn settles_its_exit_once_including_for_late_callbacks() {
    let (handle, _) = handle();
    let heard = Heard::default();
    on_exit(&handle, &heard);
    handle.turn_ended(&()).unwrap();

    handle.exited(&(), 130, "out").unwrap();
    handle.exited(&(), 1, "again").unwrap();
    on_exit(&handle, &heard);

    assert_eq!(*heard.borrow(), ["exit 130 out", "exit 130 out"]);
}

#[test]
fn hands_each_callback_that_subscribes_as_it_is_returned_the_output_so_far() {
    let (handle, watched) = handle();
    let (first, second) = (Heard::default(), Heard::default());
    handle.output(&(), "> serve", true).unwrap();
    on_output(&handle, &first);
    on_output(&handle, &second);
    handle.output(&(), "ready", false).unwrap();
    handle.turn_ended(&()).unwrap();

    assert!(watched.borrow().is_empty());
    assert_eq!(*first.borrow(), ["output > serve (header)", "output ready"]);
    assert_eq!(*second.borrow(), *first.borrow());
}

#[test]
fn holds_an_exit_that_comes_before_it_is_returned_until_its_output_is_heard() {
    let (handle, _) = handle();
    let heard = Heard::default();
    handle.output(&(), "port in use", false).unwrap();
    handle.exited(&(), 1, "port in use").unwrap();
    on_exit(&handle, &heard);
    on_output(&handle, &heard);
    assert_eq!(*heard.borrow(), ["output port in use"]);

    handle.turn_ended(&()).unwrap();
    assert_eq!(
        *heard.borrow(),
        ["output port in use", "exit 1 port in use"]
    );
    on_output(&handle, &heard);
    assert_eq!(heard.borrow().len(), 2);
}

#[test]
fn holds_an_exit_that_comes_as_it_is_returned_until_a_later_callback_heard_the_output() {
    let (handle, _) = handle();
    let heard = Heard::default();
    handle.output(&(), "port in use", false).unwrap();
    on_exit(&handle, &heard);
    handle.exited(&(), 1, "port in use").unwrap();
    on_output(&handle, &heard);

    handle.turn_ended(&()).unwrap();
    assert_eq!(
        *heard.borrow(),
        ["output port in use", "exit 1 port in use"]
    );
}

#[test]
fn stops_output_nothing_subscribed_to_as_it_was_returned_until_something_does() {
    let (handle, watched) = handle();
    let heard = Heard::default();
    handle.output(&(), "early", false).unwrap();
    handle.turn_ended(&()).unwrap();
    handle.output(&(), "in flight", false).unwrap();

    assert_eq!(*watched.borrow(), [false]);
    on_output(&handle, &heard);
    handle.output(&(), "later", false).unwrap();

    assert_eq!(*watched.borrow(), [false, true]);
    assert_eq!(*heard.borrow(), ["output later"]);
}

#[test]
fn lets_a_callback_that_subscribes_after_the_exit_hear_what_is_left_running() {
    let (handle, watched) = handle();
    let heard = Heard::default();
    handle.exited(&(), 0, "serving").unwrap();
    handle.turn_ended(&()).unwrap();
    on_output(&handle, &heard);
    handle.output(&(), "later", false).unwrap();

    assert_eq!(*watched.borrow(), [false, true]);
    assert_eq!(*heard.borrow(), ["output later"]);
}

#[test]
fn stops_asking_for_output_once_rust_sends_no_more() {
    let (handle, watched) = handle();
    handle.exited(&(), 0, "").unwrap();
    handle.turn_ended(&()).unwrap();
    handle.close();
    on_output(&handle, &Heard::default());

    assert_eq!(*watched.borrow(), [false]);
}

#[test]
fn hands_an_exit_on_at_once_when_it_holds_no_output() {
    let (handle, watched) = handle();
    let heard = Heard::default();
    handle.hold_no_output();
    on_exit(&handle, &heard);
    handle.exited(&(), 0, "").unwrap();
    on_exit(&handle, &heard);

    assert!(watched.borrow().is_empty());
    assert_eq!(*heard.borrow(), ["exit 0 ", "exit 0 "]);
}
