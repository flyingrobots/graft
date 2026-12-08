// line comment
/* block comment */
/// doc comment
use std::fmt;

pub struct Point {
    x: i32,
}

pub enum Shape {
    Dot,
}

pub trait Area {
    fn area(&self) -> f64;
}

impl Point {
    pub fn add(&self, a: i32) -> i32 {
        let text = "hello";
        let ch = 'x';
        let raw = r#"raw"#;
        let int = 42;
        let float = 1.5;
        let flag = true;
        if a > 1 {
            return a + self.x;
        }
        a + int
    }
}
