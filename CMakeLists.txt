cmake_minimum_required(VERSION 3.21)
project(WorldLoomLandform LANGUAGES CXX)
find_package(WorldLoom CONFIG REQUIRED)
worldloom_native_extension(
    MANIFEST extension.json
    RUNTIME field.cpp
    WASM portable.cpp
    WASM_DEPENDS core.hpp
    CLIENT client)
