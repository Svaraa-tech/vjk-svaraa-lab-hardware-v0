# Svaraa pendant on Zephyr / nRF Connect SDK: the portable pendant core (firmware/pendant), a thin C++ wrapper
# (src/svaraa_core.cpp) and the Bluetooth side in C (src/svaraa_gatt.c: GATT service, bonding, LE Audio speaker mode).
# Nothing here builds unless CONFIG_SVARAA_PENDANT=y, so the module can sit in a multi-image (sysbuild) build
# without touching the network core.
if(CONFIG_SVARAA_PENDANT)
  set(SVARAA_PENDANT_CORE ${CMAKE_CURRENT_LIST_DIR}/../../pendant)
  zephyr_library_named(svaraa_pendant)
  zephyr_library_sources(
    src/svaraa_gatt.c
    src/svaraa_core.cpp
    ${SVARAA_PENDANT_CORE}/pendant.cpp
  )
  zephyr_library_include_directories(src ${SVARAA_PENDANT_CORE})
endif()
