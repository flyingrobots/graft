package main

import "fmt"

// line comment
/* block comment */
type Point struct {
	X int
}

func add(a int, b int) int {
	if a > 0 {
		return a + 42
	}
	fmt.Println("hello", 'x', 1.5)
	return b
}
