#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod controls;
mod desktop;
mod discord;
mod lan;
mod listen;
mod media;
mod playlist;
mod profile;
mod rooms;
mod runtime;
mod updates;

fn main() {
    desktop::run();
}
