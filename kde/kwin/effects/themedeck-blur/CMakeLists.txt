cmake_minimum_required(VERSION 3.16)
project(kwin-effects-themedeck-blur)

set(KF_MIN_VERSION "6.0.0")
set(QT_MIN_VERSION "6.6.0")

find_package(ECM REQUIRED NO_MODULE)
set(CMAKE_MODULE_PATH ${CMAKE_MODULE_PATH} ${ECM_MODULE_PATH})

include(FeatureSummary)
include(KDEInstallDirs)
include(KDECMakeSettings)
include(KDECompilerSettings NO_POLICY_SCOPE)
include(ECMQtDeclareLoggingCategory)

find_package(Qt6 ${QT_MIN_VERSION} CONFIG REQUIRED COMPONENTS Core Gui Widgets DBus Quick Qml)
find_package(KF6 ${KF_MIN_VERSION} REQUIRED COMPONENTS Config ConfigWidgets CoreAddons WindowSystem I18n KCMUtils)
find_package(KWin REQUIRED COMPONENTS kwineffects)
find_package(KDecoration3 REQUIRED)
find_package(XCB COMPONENTS XCB)

# KWin loads effects from Qt's plugin directory (e.g. /usr/lib64/qt6/plugins
# on Fedora), which differs from KDE_INSTALL_PLUGINDIR's default on some distros.
set(THEMEDECK_KWIN_PLUGIN_DIR "" CACHE PATH "Qt plugin dir used by KWin effects")
if(NOT THEMEDECK_KWIN_PLUGIN_DIR)
    find_program(QMAKE6_EXECUTABLE NAMES qmake6 qmake-qt6)
    if(QMAKE6_EXECUTABLE)
        execute_process(COMMAND "${QMAKE6_EXECUTABLE}" -query QT_INSTALL_PLUGINS
                        OUTPUT_VARIABLE _td_qt_plugins
                        OUTPUT_STRIP_TRAILING_WHITESPACE
                        ERROR_QUIET)
    endif()
    if(NOT _td_qt_plugins)
        set(_td_qt_plugins "/usr/lib64/qt6/plugins")
    endif()
    set(THEMEDECK_KWIN_PLUGIN_DIR "${_td_qt_plugins}" CACHE PATH "Qt plugin dir used by KWin effects" FORCE)
endif()
# Override KDEInstallDirs' default (kcoreaddons_add_plugin reads this variable).
set(KDE_INSTALL_PLUGINDIR "${THEMEDECK_KWIN_PLUGIN_DIR}")

set(CMAKE_LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
configure_file(${CMAKE_CURRENT_SOURCE_DIR}/metadata.json
               ${CMAKE_CURRENT_BINARY_DIR}/metadata.json.stripped COPYONLY)

set(blur_SOURCES
    blur.cpp
    main.cpp
    blur.qrc
)

kconfig_add_kcfg_files(blur_SOURCES blurconfig.kcfgc)

# KWin caches a loaded .so by its plugin id; a fresh id per build
# avoids stale plugins without logging out.
set(THEMEDECK_BLUR_ID "themedeck_blur" CACHE STRING "KWin effect plugin id")
kcoreaddons_add_plugin(${THEMEDECK_BLUR_ID} SOURCES ${blur_SOURCES} INSTALL_NAMESPACE "kwin/effects/plugins")
target_link_libraries(${THEMEDECK_BLUR_ID} PRIVATE
    KWin::kwin
    KF6::ConfigCore
    KF6::ConfigGui
    KF6::CoreAddons
    KF6::WindowSystem
    KF6::I18n
    Qt6::Core
    Qt6::Gui
    Qt6::DBus
    Qt6::Quick
    Qt6::Qml
    KDecoration3::KDecoration
    XCB::XCB
)

feature_summary(WHAT ALL FATAL_ON_MISSING_REQUIRED_PACKAGES)
