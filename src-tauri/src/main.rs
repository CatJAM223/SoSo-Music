#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod controls;
mod desktop;
mod discord;
mod lan;
mod library;
mod listen;
mod lyrics;
mod media;
mod offline;
mod playlist;
mod privacy;
mod profile;
mod rooms;
mod runtime;
mod updates;

fn main() {
    desktop::run();
}
