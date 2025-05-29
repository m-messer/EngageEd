import { mount } from '@vue/test-utils'
import { expect, test } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import Home from "../../src/components/Home.vue";
import Register from "../../src/components/Register.vue";
import Login from "../../src/components/Login.vue";

const vuetify = createVuetify({
    components,
    directives,
})


global.ResizeObserver = require('resize-observer-polyfill')

test('login shown on default', () => {
    const wrapper = mount(Home, {
        props: {},
        global: {
            components: {
                Login, Register
            },
            plugins: [vuetify],
        }
    })

    // Assert the rendered text of the component
    expect(wrapper.find('#login').exists()).toBe(true)
})
