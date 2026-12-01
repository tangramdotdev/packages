fn main() {
	println!("{}", greeting::greet(env!("BUILD_MESSAGE")));
}
