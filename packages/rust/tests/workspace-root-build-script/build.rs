// Read the message from a module and a file that it includes, so that the build script's compilation reads more than one file.
#[path = "build/message.rs"]
mod message;

fn main() {
	println!("cargo:rerun-if-changed=build.rs");
	println!("cargo:rustc-env=BUILD_MESSAGE={}", message::message());
}
